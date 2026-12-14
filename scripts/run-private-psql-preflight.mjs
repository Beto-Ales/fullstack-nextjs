import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loggingDetails, loggingResultFields, loggingSetupSql } from "./private-psql-logging.mjs";

const host = "ep-rapid-mud-bhma9m9r.c-10.eu-central-1.aws.neon.tech";
const caHash = "e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12";
const productionCommit = "1e7f49c5ef4f3041132fa97ee4388576551c827c";
const worktree = fileURLToPath(new URL("../", import.meta.url));
export const privateIdentitySql = `pg_catalog.current_database() = 'neondb'
       AND current_user = 'neondb_owner' AND session_user = 'neondb_owner'`;
export const privateJournalSql = `COALESCE((
    SELECT pg_catalog.json_agg(pg_catalog.json_build_array(created_at::text, hash)
                              ORDER BY created_at, id)
    FROM drizzle.__drizzle_migrations
  ), '[]'::json)`;
export const privateToolsRoot = join(homedir(), "AppData", "Local", "Temp", "AWC-tools-postgresql-18.7-4-x64");
const sql = String.raw`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_catalog.current_setting('transaction_read_only') = 'on'
       AND ${privateIdentitySql} AS identity_ok,
       pg_catalog.current_setting('server_version_num') AS version_number
\gset
\if :identity_ok
\else
ROLLBACK;
\quit
\endif
SELECT pg_catalog.to_regclass('public.users') IS NOT NULL
       AND pg_catalog.to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS catalog_ok
\gset
\if :catalog_ok
\else
ROLLBACK;
\quit
\endif
SELECT pg_catalog.json_build_object(
  'journal', ${privateJournalSql},
  'superAdminCount', (SELECT pg_catalog.count(*) FROM public.users WHERE role = 'SUPER_ADMIN'),
  'logParameterMaxLength', (SELECT setting::integer FROM pg_catalog.pg_settings WHERE name = 'log_parameter_max_length'),
  'logParameterMaxLengthOnError', (SELECT setting::integer FROM pg_catalog.pg_settings WHERE name = 'log_parameter_max_length_on_error')
);
ROLLBACK;
\echo :version_number
`;

const loggingSettings = {
  log_parameter_max_length: "0",
  log_parameter_max_length_on_error: "0",
  log_error_verbosity: "terse",
};
const loggingSql = String.raw`BEGIN READ ONLY;
SELECT pg_catalog.current_setting('transaction_read_only') = 'on'
       AND ${privateIdentitySql} AS identity_ok
\gset
\if :identity_ok
\else
ROLLBACK;
\echo logging_identity_rejected
\quit
\endif
${Object.entries(loggingSettings).map(([name, value]) => String.raw`
SAVEPOINT logging_setting;
\set ON_ERROR_STOP off
SET LOCAL ${name} = '${value}';
\set state_${name} :SQLSTATE
\set ON_ERROR_STOP on
\if :ERROR
ROLLBACK TO SAVEPOINT logging_setting;
\endif
RELEASE SAVEPOINT logging_setting;`).join("\n")}
SELECT pg_catalog.json_build_object(
  'parameters', pg_catalog.json_build_object(
    ${Object.keys(loggingSettings).map((name) => `'${name}', pg_catalog.json_build_array(
      pg_catalog.has_parameter_privilege(current_user, '${name}', 'SET'),
      :'state_${name}', pg_catalog.current_setting('${name}')
    )`).join(",\n    ")}
  ),
  'pgAudit', pg_catalog.json_build_object(
    'extensionInstalled', EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pgaudit'),
    'sessionLogging', (SELECT setting <> 'none' FROM pg_catalog.pg_settings WHERE name = 'pgaudit.log'),
    'objectAuditRoleConfigured', (SELECT setting <> '' FROM pg_catalog.pg_settings WHERE name = 'pgaudit.role'),
    'logParameters', (SELECT setting = 'on' FROM pg_catalog.pg_settings WHERE name = 'pgaudit.log_parameter')
  )
);
\set QUIET off
ROLLBACK;
\echo logging_rollback_confirmed
`;

const loggingDiagnosticSql = String.raw`BEGIN READ ONLY;
SELECT pg_catalog.current_setting('transaction_read_only') = 'on'
       AND ${privateIdentitySql} AS identity_ok
\gset
\if :identity_ok
\else
ROLLBACK;
\echo logging_identity_rejected
\quit
\endif
${loggingSetupSql}
SELECT pg_catalog.json_build_object(${loggingResultFields});
\set QUIET off
ROLLBACK;
\echo logging_rollback_confirmed
`;

function loggingResult(stdout, diagnostic) {
  if (stdout === "logging_identity_rejected") return { ok: false, phase: "identity" };
  const match = /^(\{[^\r\n]*\})\r?\nROLLBACK\r?\nlogging_rollback_confirmed$/.exec(stdout);
  if (!match) return { ok: false, phase: "verification" };

  const payload = JSON.parse(match[1]);
  if (diagnostic) {
    const details = loggingDetails(payload);
    return { ok: details.blockers.length === 0, tlsVerified: true, channelBindingRequired: true,
      readOnly: true, identityVerified: true, rollbackConfirmed: true, ...details };
  }
  const { parameters, pgAudit } = payload;
  const results = {};
  for (const [name, target] of Object.entries(loggingSettings)) {
    const value = parameters?.[name];
    if (!Array.isArray(value) || value.length !== 3) return { ok: false, phase: "verification" };
    const [hasSetPrivilege, sqlState, effective] = value;
    if (typeof hasSetPrivilege !== "boolean" || typeof sqlState !== "string"
      || !/^[0-9A-Z]{5}$/.test(sqlState) || typeof effective !== "string") return { ok: false, phase: "verification" };
    const matches = effective === target;
    let status = "set-failed";
    if (sqlState === "00000") status = matches ? "applied" : "value-mismatch";
    if (sqlState === "42501") status = "permission-denied";
    results[name] = { hasSetPrivilege, status, effective: matches ? target : null };
  }
  const { extensionInstalled, sessionLogging, objectAuditRoleConfigured, logParameters } = pgAudit;
  if (typeof extensionInstalled !== "boolean"
    || [sessionLogging, objectAuditRoleConfigured, logParameters].some((value) =>
      value !== null && typeof value !== "boolean")) return { ok: false, phase: "verification" };

  const ok = Object.values(results).every(({ status }) => status === "applied");
  return { ok, ...(ok ? {} : { phase: "logging-settings" }),
    tlsVerified: true, channelBindingRequired: true, readOnly: true,
    identityVerified: true, rollbackConfirmed: true, parameters: results,
    pgAudit: { extensionInstalled, sessionLogging, objectAuditRoleConfigured, logParameters } };
}

function quoteConninfo(value) {
  return "'" + value.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
}

export function loadMigrationVariants({
  readLocal = (path) => readFileSync(join(worktree, path)),
  readGit = (path) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const result = spawnSync("git", ["cat-file", "blob", `${productionCommit}:${path}`], {
      cwd: worktree, env: { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
      timeout: 5000, windowsHide: true,
    });
    if (result.error || result.status !== 0) throw new Error("Production blob unavailable");
    return result.stdout;
  },
} = {}) {
  function readPair(path) {
    const git = readGit(path);
    const local = readLocal(path);
    // Latin-1 preserves every byte during the comparison, including invalid UTF-8.
    const normalize = (bytes) => bytes.toString("latin1").replaceAll("\r\n", "\n");
    if (normalize(git) !== normalize(local)) throw new Error("Content differs beyond line endings");
    return { git, local };
  }

  const { entries } = JSON.parse(readPair("drizzle/meta/_journal.json").git.toString());
  if (entries.length !== 17) throw new Error("Unexpected Production journal length");
  // Drizzle 0.44.7 hashes the entire SQL after decoding it as UTF-8.
  const hash = (bytes) => createHash("sha256").update(bytes.toString()).digest("hex");
  return entries.map(({ tag, when }) => {
    if (typeof tag !== "string" || !/^\d{4}_[a-z0-9_]+$/.test(tag)) throw new Error("Invalid migration tag");
    const { git, local } = readPair(`drizzle/${tag}.sql`);
    return { folderMillis: when, gitHash: hash(git), worktreeHash: hash(local) };
  });
}

export function compareJournal(expected, journal) {
  const remaining = new Map(expected.map((entry) => [String(entry.folderMillis), entry]));
  const timestamps = new Set();
  const hashes = new Set();
  let additionalRows = 0;
  let duplicateRows = 0;
  let divergentRows = 0;
  let gitOnlyRows = 0;
  let worktreeOnlyRows = 0;
  let bothRows = 0;
  let orderMatches = true;
  let previousTimestamp;
  for (const [timestamp, hash] of journal) {
    if (timestamp !== null) {
      const time = BigInt(timestamp);
      if (previousTimestamp !== undefined && time <= previousTimestamp) orderMatches = false;
      previousTimestamp = time;
    }
    if (timestamps.has(timestamp) || hashes.has(hash)) duplicateRows++;
    timestamps.add(timestamp);
    hashes.add(hash);
    const entry = remaining.get(timestamp);
    if (!entry) {
      additionalRows++;
    } else {
      const matchesGit = entry.gitHash === hash;
      const matchesWorktree = entry.worktreeHash === hash;
      if (matchesGit && matchesWorktree) bothRows++;
      else if (matchesGit) gitOnlyRows++;
      else if (matchesWorktree) worktreeOnlyRows++;
      else divergentRows++;
      remaining.delete(timestamp);
    }
  }
  const missingRows = remaining.size;
  let match = "mismatch";
  if (orderMatches && missingRows === 0 && additionalRows === 0 && duplicateRows === 0 && divergentRows === 0) {
    if (gitOnlyRows && worktreeOnlyRows) match = "mixed-line-endings";
    else if (gitOnlyRows) match = "git";
    else if (worktreeOnlyRows) match = "worktree";
    else match = "both";
  }
  return {
    exact: match === "git" || match === "worktree" || match === "both",
    match, orderMatches,
    expectedRows: expected.length,
    differingLocalHashes: expected.filter(({ gitHash, worktreeHash }) => gitHash !== worktreeHash).length,
    gitOnlyRows, worktreeOnlyRows, bothRows,
    missingRows, additionalRows, duplicateRows, divergentRows,
  };
}

export function privateToolPaths(root, { read = readFileSync, exists = existsSync,
  verifyCa = (bytes) => createHash("sha256").update(bytes).digest("hex") === caHash } = {}) {
  const exe = join(root, "extracted", "pgsql", "bin", "psql.exe");
  const ca = join(root, "mozilla-ca-verified.pem");
  const passfile = join(root, "no-password-file");
  if (!exists(exe) || exists(passfile) || !verifyCa(read(ca))) throw new Error("Local tools unavailable");
  return { exe, ca, passfile };
}

export function privateConnection({ ca, passfile }, env, read = readFileSync) {
  const input = read(new URL("../.env.bootstrap.local", import.meta.url), "utf8");
  const match = /^\uFEFF?NEON_PASSWORD=([^\0\r\n]+)(?:\r?\n)?$/.exec(input);
  if (!match || !match[1].trim()) throw new Error("Invalid private configuration");
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(?:SystemRoot|WINDIR|TEMP|TMP)$/i.test(key)));
  childEnv.PGPASSWORD = match[1];
  const conninfo = [
    `host=${host}`, "port=5432", "dbname=neondb", "user=neondb_owner",
    "sslmode=verify-full", `sslrootcert=${quoteConninfo(ca)}`, "channel_binding=require",
    "gssencmode=disable", "sslcertmode=disable", "connect_timeout=15",
    `passfile=${quoteConninfo(passfile)}`, "options='-c search_path=pg_catalog -c statement_timeout=15000'",
  ].join(" ");
  return { childEnv, conninfo };
}

export function runPrivatePreflight({ args, root, env, read = readFileSync,
  loadMigrations = loadMigrationVariants,
  exists = existsSync, launch = spawnSync, verifyCa }) {
  const diagnostic = args[0] === "--diagnose-logging";
  const checkLogging = diagnostic || args[0] === "--check-logging-permissions";
  if (args.length !== 1 || (!checkLogging && args[0] !== "--verify")) return { ok: false, phase: "usage" };
  let phase = "local-tools";
  try {
    const tools = privateToolPaths(root, { read, exists, verifyCa });
    phase = "local-migrations";
    const expected = checkLogging ? null : loadMigrations();
    if (expected && (!expected.length || new Set(expected.map(({ gitHash }) => gitHash)).size !== expected.length
      || new Set(expected.map(({ worktreeHash }) => worktreeHash)).size !== expected.length
      || expected.some(({ folderMillis, gitHash, worktreeHash }, index) => (
        !Number.isSafeInteger(folderMillis) || folderMillis <= (expected[index - 1]?.folderMillis ?? 0)
        || [gitHash, worktreeHash].some((hash) => typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
      )))) return { ok: false, phase };

    phase = "private-config";
    const { childEnv, conninfo } = privateConnection(tools, env, read);
    phase = "psql";
    let result;
    try {
      result = launch(tools.exe, ["-X", "-w", "-n", "-qAt", "-v", "ON_ERROR_STOP=1",
        "--dbname", conninfo, "-f", "-"], {
        env: childEnv, input: diagnostic ? loggingDiagnosticSql : checkLogging ? loggingSql : sql,
        encoding: "utf8", windowsHide: true,
        timeout: 75000, maxBuffer: 65536,
      });
    } finally {
      delete childEnv.PGPASSWORD;
    }
    if (result.status !== 0 || result.error) return { ok: false, phase };
    phase = "verification";
    const stdout = result.stdout.trim();
    if (checkLogging) return loggingResult(stdout, diagnostic);
    const values = /^(\{[^\r\n]*\})\r?\n(\d{5,6})$/.exec(stdout);
    if (!values) return { ok: false, phase };
    const { journal, superAdminCount, logParameterMaxLength, logParameterMaxLengthOnError } = JSON.parse(values[1]);
    if (!Number.isSafeInteger(superAdminCount) || superAdminCount < 0 || !Array.isArray(journal)
      || [logParameterMaxLength, logParameterMaxLengthOnError].some((value) => !Number.isSafeInteger(value) || value < -1)
      || journal.some((row) => !Array.isArray(row) || row.length !== 2
        || (row[0] !== null && (typeof row[0] !== "string" || !/^-?\d+$/.test(row[0])))
        || typeof row[1] !== "string")) return { ok: false, phase };

    const migrations = compareJournal(expected, journal);
    return { ok: migrations.exact, tlsVerified: true, channelBindingRequired: true, readOnly: true,
      identityVerified: true, versionNumber: Number(values[2]), journalRows: journal.length,
      distinctJournalHashes: new Set(journal.map(([, hash]) => hash)).size, migrations, superAdminCount,
      logParameterMaxLength, logParameterMaxLengthOnError };
  } catch {
    return { ok: false, phase };
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = runPrivatePreflight({
    args: process.argv.slice(2),
    root: privateToolsRoot,
    env: process.env,
  });
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
