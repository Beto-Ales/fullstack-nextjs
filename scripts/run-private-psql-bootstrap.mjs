import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createInterface as createPrompt } from "node:readline/promises";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import bcrypt from "bcrypt";
import { z } from "zod";

import { bootstrapEmailSchema, validBootstrapPassword } from "./create-super-admin.mjs";
import {
  compareJournal, loadMigrationVariants, privateConnection, privateIdentitySql, privateJournalSql,
  privateToolPaths, privateToolsRoot,
} from "./run-private-psql-preflight.mjs";

import { loggingIssues, loggingResultFields, loggingSetupSql } from "./private-psql-logging.mjs";

const emailSchema = bootstrapEmailSchema(z);
const prepareSql = String.raw`BEGIN ISOLATION LEVEL SERIALIZABLE READ WRITE;
LOCK TABLE public.users IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE drizzle.__drizzle_migrations IN SHARE MODE NOWAIT;
${loggingSetupSql}
SELECT pg_catalog.json_build_object(
  'identity', ${privateIdentitySql},
  'transactionOk', pg_catalog.current_setting('transaction_isolation') = 'serializable'
    AND pg_catalog.current_setting('transaction_read_only') = 'off',
  ${loggingResultFields},
  'usersTableOk', EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid = 'public.users'::regclass AND relkind = 'r'
      AND NOT relrowsecurity AND NOT relhasrules AND NOT relhassubclass
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.users'::regclass AND NOT tgisinternal AND tgenabled <> 'D'
  ),
  'journal', ${privateJournalSql},
  'hasSuperAdmin', EXISTS (SELECT 1 FROM public.users WHERE role = 'SUPER_ADMIN')
);
`;

const emailValue = "pg_catalog.convert_from(pg_catalog.decode($1, 'base64'), 'UTF8')";
const hashValue = "pg_catalog.convert_from(pg_catalog.decode($2, 'base64'), 'UTF8')";
const insertSql = `INSERT INTO public.users (id, email, email_normalized, password_hash, role, status, created_at, updated_at)
VALUES ($3, ${emailValue}, ${emailValue}, ${hashValue}, 'SUPER_ADMIN', 'ACTIVE', now(), now())`;
const verifySql = `SELECT pg_catalog.count(*) = 1 AND COALESCE(pg_catalog.bool_and(
  id = $3 AND email = ${emailValue} AND email_normalized = ${emailValue} AND password_hash = ${hashValue}
  AND status = 'ACTIVE' AND deactivated_at IS NULL AND created_at = now() AND updated_at = now()
), false) FROM public.users WHERE role = 'SUPER_ADMIN'`;

function bind(sql, values) {
  // psql receives only single-token values. It sends them via the extended protocol.
  if (values.some((value) => !/^[A-Za-z0-9+/=-]+$/.test(value))) throw new Error("Invalid bind token");
  return sql + "\n\\bind " + values.join(" ") + "\n\\g\n";
}

export function launchSession(exe, args, options) {
  const child = spawn(exe, args, { ...options, stdio: ["pipe", "pipe", "ignore"], timeout: 60000 });
  const exit = new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => child.kill());
  let bytes = 0;
  child.stdout.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > 65536) child.kill();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  return {
    send: (command) => {
      if (child.stdin.destroyed || child.exitCode !== null) throw new Error("psql unavailable");
      child.stdin.write(command);
    },
    line: async () => (await iterator.next()).value,
    finish: () => {
      child.stdin.end();
      return exit;
    },
    close: async () => {
      child.stdin.destroy();
      lines.close();
      if (child.exitCode === null) child.kill();
      await exit;
    },
  };
}

export async function runPrivateBootstrap({
  args, root, env, readAccount, read, exists, verifyCa,
  loadMigrations = loadMigrationVariants, hashPassword = bcrypt.hash, launch = launchSession,
}) {
  const rejected = (phase) => ({ ok: false, outcome: "rejected", phase });
  if (args.length !== 1 || args[0] !== "--create-super-admin") return rejected("usage");
  let phase = "local-tools";
  let session;
  try {
    const tools = privateToolPaths(root, { read, exists, verifyCa });
    phase = "local-migrations";
    const expected = loadMigrations();
    if (!expected.length || !compareJournal(expected,
      expected.map(({ folderMillis, gitHash }) => [String(folderMillis), gitHash])).exact) return rejected(phase);
    phase = "account-input";
    const account = await readAccount();
    const email = emailSchema.safeParse(account.email).data;
    if (!email || !validBootstrapPassword(account.password)) return rejected(phase);
    phase = "bcrypt";
    const hash = await hashPassword(account.password, 12);
    if (!/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/.test(hash)) return rejected(phase);
    const encodedEmail = Buffer.from(email, "utf8").toString("base64");
    const values = [encodedEmail, Buffer.from(hash, "utf8").toString("base64"), randomUUID()];

    phase = "private-config";
    const { childEnv, conninfo } = privateConnection(tools, env, read);
    phase = "connection";
    try {
      session = launch(tools.exe, ["-X", "-w", "-n", "-qAt", "-v", "ON_ERROR_STOP=1",
        "-v", "VERBOSITY=terse", "-v", "SHOW_CONTEXT=never", "--dbname", conninfo, "-f", "-"],
      { env: childEnv, windowsHide: true });
    } finally {
      delete childEnv.PGPASSWORD;
    }

    phase = "identity";
    session.send(`SELECT ${privateIdentitySql};\n`);
    if (await session.line() !== "t") return rejected(phase);
    phase = "transaction-setup";
    session.send(prepareSql);
    const setupLine = await session.line();
    if (!setupLine) return rejected(phase);
    let setup;
    try {
      setup = JSON.parse(setupLine);
    } catch {
      return { ...rejected(phase), diagnostic: { control: "psql-setup-result", category: "invalid-result" } };
    }
    if (!setup || typeof setup !== "object" || Array.isArray(setup)) {
      return { ...rejected(phase), diagnostic: { control: "psql-setup-result", category: "invalid-result" } };
    }
    if (setup.identity !== true || setup.transactionOk !== true) return rejected(phase);
    const loggingBlocker = loggingIssues(setup).next().value;
    if (loggingBlocker) return { ...rejected(loggingBlocker.phase), diagnostic: loggingBlocker.diagnostic };
    if (setup.usersTableOk !== true) return rejected("users-table");
    const { match } = compareJournal(expected, setup.journal);
    if (match !== "git" && match !== "both") return rejected("journal");
    if (setup.hasSuperAdmin !== false) return rejected("existing-super-admin");
    phase = "email-check";
    session.send(bind(`SELECT NOT EXISTS (SELECT 1 FROM public.users WHERE email_normalized = ${emailValue})`, [encodedEmail]));
    if (await session.line() !== "t") return rejected(phase);

    phase = "insert";
    session.send("\\set QUIET off\n" + bind(insertSql, values) + "\\set QUIET on\n");
    if (await session.line() !== "INSERT 0 1") throw new Error("Insert not confirmed");
    phase = "verify-insert";
    session.send(bind(verifySql, values));
    if (await session.line() !== "t") throw new Error("Insert verification failed");

    phase = "commit";
    session.send("\\set QUIET off\nCOMMIT;\n\\echo bootstrap_commit_end\n");
    const commitTag = await session.line();
    if ((commitTag !== "COMMIT" && commitTag !== "ROLLBACK") || await session.line() !== "bootstrap_commit_end"
      || await session.finish() !== 0) throw new Error("Commit not confirmed");
    if (commitTag === "ROLLBACK") return { ok: false, outcome: "transaction-aborted", phase };
    return { ok: true, outcome: "commit-confirmed", created: 1 };
  } catch {
    if (phase === "commit") return { ok: false, outcome: "commit-uncertain" };
    if (phase === "insert" || phase === "verify-insert") return { ok: false, outcome: "transaction-aborted", phase };
    return rejected(phase);
  } finally {
    await session?.close();
  }
}

async function readPrivateAccount() {
  if (!process.stdin.isTTY || !process.stderr.isTTY || process.stdin.isRaw) throw new Error("Private terminal required");
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createPrompt({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
  const abort = new AbortController();
  prompt.once("SIGINT", () => abort.abort());
  prompt.once("close", () => abort.abort());
  async function ask(label) {
    process.stderr.write(label);
    try {
      return await prompt.question("", { signal: abort.signal });
    } finally {
      process.stderr.write("\n");
    }
  }
  try {
    return { email: await ask("Correo ficticio (oculto): "), password: await ask("Contraseña de la cuenta (oculta): ") };
  } finally {
    prompt.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runPrivateBootstrap({
    args: process.argv.slice(2), root: privateToolsRoot, env: process.env, readAccount: readPrivateAccount,
  }).then((result) => {
    console.log(JSON.stringify(result));
    process.exitCode = result.ok ? 0 : 1;
  }).catch(() => {
    console.log('{"ok":false,"outcome":"unknown"}');
    process.exitCode = 1;
  });
}
