import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import bcrypt from "bcrypt";
import { launchSession, runPrivateBootstrap } from "./run-private-psql-bootstrap.mjs";
import { privateToolsRoot } from "./run-private-psql-preflight.mjs";

const exec = promisify(execFile);
const bin = join(privateToolsRoot, "extracted", "pgsql", "bin");
const directory = await mkdtemp(join(tmpdir(), "awc-bootstrap-integration-"));
const data = join(directory, "data");
const log = join(directory, "postgres.log");
const email = "o'neil+integration@example.test";
const password = "Prueba \ con ñ y 🔐 ' /";
const databasePassword = "synthetic-cluster-password";
const hash = await bcrypt.hash(password, 12);
const journalHash = "a".repeat(64);
const migrations = [{ folderMillis: 1000, gitHash: journalHash, worktreeHash: journalHash }];
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(SystemRoot|WINDIR|TEMP|TMP)$/i.test(key)));
const run = (name, args, inputEnv = childEnv) =>
  exec(join(bin, name + ".exe"), args, { env: inputEnv, windowsHide: true, timeout: 30000 });

const socket = createServer();
await new Promise((resolve, reject) => {
  socket.once("error", reject);
  socket.listen(0, "127.0.0.1", resolve);
});
const { port } = socket.address();
await new Promise((resolve) => socket.close(resolve));
const address = `host=127.0.0.1 port=${port} dbname=neondb sslmode=disable connect_timeout=3 application_name=awc_integration`;
const psql = join(bin, "psql.exe");
const admin = (sql, database = "neondb") => run("psql", [
  "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1", "--dbname",
  `${address} user=fixture_admin dbname=${database}`, "-c", sql,
]).then(({ stdout }) => stdout.trim());

function bootstrap(wrap = (session) => session) {
  return runPrivateBootstrap({
    args: ["--create-super-admin"], root: privateToolsRoot, env: childEnv,
    read: () => `NEON_PASSWORD=${databasePassword}\n`,
    verifyCa: () => true,
    loadMigrations: () => migrations,
    readAccount: () => ({ email: ` ${email.toUpperCase()} `, password }),
    // The same bcrypt output is used as a canary in server logs.
    hashPassword: (value, cost) => {
      assert.equal(value, password);
      assert.equal(cost, 12);
      return hash;
    },
    launch: (_exe, args, options) => {
      const localArgs = [...args];
      localArgs[localArgs.indexOf("--dbname") + 1] = `${address} user=neondb_owner`;
      return wrap(launchSession(psql, localArgs, options));
    },
  });
}

const count = () => admin("SELECT count(*) FROM public.users");
const reset = () => admin("TRUNCATE public.users");
async function rejection(phase, rows) {
  const result = await bootstrap();
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "rejected");
  assert.equal(result.phase, phase);
  assert.equal(await count(), String(rows));
}

async function holdLock(table) {
  const session = launchSession(psql, ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
    "--dbname", `${address} user=fixture_admin`, "-f", "-"], { env: childEnv, windowsHide: true });
  session.send(`BEGIN;\nLOCK TABLE ${table} IN ROW EXCLUSIVE MODE;\nSELECT 'held';\n`);
  assert.equal(await session.line(), "held");
  return session;
}

let scenario = "initdb";
let server;
let serverExit;
console.log(JSON.stringify({ directory, port }));
try {
  await run("initdb", ["-D", data, "-U", "fixture_admin", "-A", "trust", "--no-locale", "--encoding=UTF8"]);
  await writeFile(join(data, "postgresql.auto.conf"), [
    "listen_addresses = '127.0.0.1'", `port = ${port}`, "log_statement = 'all'",
    "log_parameter_max_length = -1", "log_parameter_max_length_on_error = 0",
  ].join("\n") + "\n");
  await writeFile(join(data, "pg_hba.conf"), [
    "host all neondb_owner 127.0.0.1/32 scram-sha-256",
    "host all fixture_admin 127.0.0.1/32 trust",
  ].join("\n") + "\n");
  scenario = "start";
  const logFile = await open(log, "wx");
  try {
    server = spawn(join(bin, "postgres.exe"), ["-D", data], {
      env: childEnv, windowsHide: true, stdio: ["ignore", logFile.fd, logFile.fd],
    });
    serverExit = new Promise((resolve) => {
      server.once("error", () => resolve(null));
      server.once("exit", resolve);
    });
  } finally {
    await logFile.close();
  }
  const deadline = Date.now() + 15000;
  while (!(await readFile(log, "utf8")).includes("database system is ready to accept connections")) {
    if (!server.pid || server.exitCode !== null || Date.now() >= deadline) throw new Error("Cluster not ready");
    await delay(100);
  }
  scenario = "schema";
  await admin(`CREATE ROLE neondb_owner LOGIN PASSWORD '${databasePassword}'`, "postgres");
  await admin("CREATE DATABASE neondb OWNER neondb_owner", "postgres");
  await admin(`
    SET ROLE neondb_owner;
    CREATE TYPE public.user_role AS ENUM ('STUDENT', 'SUPER_ADMIN');
    CREATE TYPE public.user_status AS ENUM ('ACTIVE', 'DISABLED');
    CREATE TABLE public.users (
      id text PRIMARY KEY, email text NOT NULL, email_normalized text UNIQUE NOT NULL,
      password_hash text NOT NULL, role public.user_role NOT NULL,
      status public.user_status NOT NULL, deactivated_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE SCHEMA drizzle;
    CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint);
    INSERT INTO drizzle.__drizzle_migrations(hash, created_at) VALUES ('${journalHash}', 1000);
  `);
  scenario = "permissions";
  await rejection("logging-settings", 0);
  await admin(`GRANT SET ON PARAMETER log_parameter_max_length, log_parameter_max_length_on_error
    TO neondb_owner`);
  await rejection("logging-settings", 0);
  await admin("GRANT SET ON PARAMETER log_error_verbosity TO neondb_owner");
  await rejection("logging-unknown", 0);
  await admin("GRANT pg_read_all_settings TO neondb_owner");
  scenario = "success";
  assert.deepEqual(await bootstrap(), { ok: true, outcome: "commit-confirmed", created: 1 });
  const row = JSON.parse(await admin(`SELECT row_to_json(u) FROM public.users u`));
  assert.equal(await count(), "1");
  assert.equal(row.email, email);
  assert.equal(row.email_normalized, email);
  assert.equal(row.role, "SUPER_ADMIN");
  assert.equal(row.status, "ACTIVE");
  assert.equal(await bcrypt.compare(password, row.password_hash), true);
  assert.equal(await admin(`SELECT current_setting('log_parameter_max_length') || ',' ||
    current_setting('log_parameter_max_length_on_error') || ',' || current_setting('log_error_verbosity')`),
  "-1,0,default");
  scenario = "existing-super-admin";
  await rejection("existing-super-admin", 1);
  await reset();
  scenario = "email-conflict";
  await admin(`INSERT INTO public.users (id,email,email_normalized,password_hash,role,status)
    VALUES ('fixture', 'o''neil+integration@example.test','o''neil+integration@example.test','fixture','STUDENT','ACTIVE')`);
  await rejection("email-check", 1);
  await reset();
  scenario = "journal-divergence";
  await admin("UPDATE drizzle.__drizzle_migrations SET created_at=1001");
  await rejection("journal", 0);
  await admin("UPDATE drizzle.__drizzle_migrations SET created_at=1000");
  for (const table of ["public.users", "drizzle.__drizzle_migrations"]) {
    scenario = `lock ${table}`;
    const holder = await holdLock(table);
    try {
      await rejection("transaction-setup", 0);
    } finally {
      await holder.close();
    }
  }
  scenario = "insert-error";
  await admin("ALTER TABLE public.users ADD CONSTRAINT reject_fixture CHECK (role <> 'SUPER_ADMIN')");
  assert.deepEqual(await bootstrap(), { ok: false, outcome: "transaction-aborted", phase: "insert" });
  assert.equal(await count(), "0");
  await admin("ALTER TABLE public.users DROP CONSTRAINT reject_fixture");

  scenario = "concurrency";
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  let replies = 0;
  const first = bootstrap((session) => ({
    ...session,
    line: async () => {
      const line = await session.line();
      if (++replies === 2) {
        ready.resolve(line);
        await release.promise;
      }
      return line;
    },
  }));
  try {
    assert.ok(await Promise.race([ready.promise, first]).then((value) => typeof value === "string" && value.startsWith("{")));
    assert.equal(JSON.parse(await ready.promise).loggingOk, true);
    assert.equal(await admin(`SELECT string_agg(c.relname || ':' || l.mode, ',' ORDER BY c.relname)
      FROM pg_locks l JOIN pg_class c ON c.oid=l.relation JOIN pg_stat_activity a USING (pid)
      WHERE a.usename='neondb_owner' AND l.granted AND l.mode IN ('ShareLock','ShareRowExclusiveLock')`),
    "__drizzle_migrations:ShareLock,users:ShareRowExclusiveLock");
    await rejection("transaction-setup", 0);
  } finally {
    release.resolve();
    assert.equal((await first).outcome, "commit-confirmed");
  }
  assert.equal(await count(), "1");
  await reset();

  scenario = "connection-loss";
  replies = 0;
  assert.deepEqual(await bootstrap((session) => ({
    ...session,
    line: async () => {
      const line = await session.line();
      if (++replies === 5) {
        assert.equal(line, "t");
        assert.equal(await admin(`SELECT pg_terminate_backend(pid, 3000) FROM pg_stat_activity
          WHERE usename='neondb_owner' AND application_name='awc_integration'`), "t");
      }
      return line;
    },
  })), { ok: false, outcome: "commit-uncertain" });
  assert.equal(await count(), "0");

  scenario = "logging";
  const logs = await readFile(log, "utf8");
  const logging = {
    password: logs.includes(password),
    bcryptHash: logs.includes(hash),
    base64Email: logs.includes(Buffer.from(email).toString("base64")),
    base64Hash: logs.includes(Buffer.from(hash).toString("base64")),
    failingRowDetail: logs.includes("Failing row contains"),
    failedConstraintRecorded: logs.includes('violates check constraint "reject_fixture"'),
  };
  assert.deepEqual(logging, {
    password: false, bcryptHash: false, base64Email: false, base64Hash: false,
    failingRowDetail: false, failedConstraintRecorded: true,
  });
  console.log(JSON.stringify({ integration: "passed", logging }));
} catch {
  console.log(JSON.stringify({ integration: "failed", scenario }));
  process.exitCode = 1;
} finally {
  if (server?.pid) {
    try {
      await run("pg_ctl", ["stop", "-D", data, "-m", "fast", "-w", "-t", "15"]);
    } catch {
      if (server.exitCode === null) server.kill();
    }
    await serverExit;
    try {
      await run("pg_ctl", ["status", "-D", data]);
      console.log(JSON.stringify({ stopped: false }));
      process.exitCode = 1;
    } catch (error) {
      const stopped = error.code === 3;
      console.log(JSON.stringify({ stopped }));
      if (!stopped) process.exitCode = 1;
    }
  }
}
