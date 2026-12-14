import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";

import { loadMigrationVariants, runPrivatePreflight } from "./run-private-psql-preflight.mjs";

const secret = "synthetic test only #='";
const expected = [
  { folderMillis: 1000, gitHash: "a".repeat(64), worktreeHash: "d".repeat(64) },
  { folderMillis: 2000, gitHash: "b".repeat(64), worktreeHash: "e".repeat(64) },
];
const exactJournal = expected.map(({ folderMillis, gitHash }) => [String(folderMillis), gitHash]);
const makeStdout = (journal, superAdminCount = 0) =>
  JSON.stringify({ journal, superAdminCount, logParameterMaxLength: -1, logParameterMaxLengthOnError: 0 })
  + "\r\n180007\r\n";

function simulate(overrides = {}, stdout = makeStdout(exactJournal, 2)) {
  let calls = 0;
  let optionsSeen;
  const result = runPrivatePreflight({
    args: ["--verify"], root: "C:/synthetic",
    env: { PGPASSWORD: "inherited", PGHOSTADDR: "wrong", SSLKEYLOGFILE: "wrong", SystemRoot: "fixture" },
    exists: (path) => path.endsWith("psql.exe"),
    read: (path) => typeof path === "string" ? Buffer.from("fake ca") : "NEON_PASSWORD=" + secret + "\r\n",
    verifyCa: () => true,
    loadMigrations: () => expected,
    launch: (exe, args, options) => {
      calls++;
      optionsSeen = { ...options, env: { ...options.env } };
      assert.ok(exe.endsWith("psql.exe"));
      assert.ok(args.includes("-X") && args.includes("-w") && args.includes("ON_ERROR_STOP=1"));
      const conn = args[args.indexOf("--dbname") + 1];
      assert.match(conn, /^host=ep-rapid-mud-bhma9m9r\.c-10\.eu-central-1\.aws\.neon\.tech port=5432 dbname=neondb user=neondb_owner /);
      assert.match(conn, /sslmode=verify-full .*channel_binding=require/);
      assert.match(conn, /sslrootcert=.*mozilla-ca-verified\.pem/);
      assert.ok(!args.join(" ").includes(secret));
      return { status: 0, stdout, stderr: secret };
    },
    ...overrides,
  });
  assert.ok(!JSON.stringify(result).includes(secret));
  return { result, calls, optionsSeen };
}

test("launches one simulated process with strict TLS and gated read-only SQL", () => {
  const { result, calls, optionsSeen } = simulate();
  assert.equal(result.ok, true);
  assert.equal(result.journalRows, 2);
  assert.equal(result.distinctJournalHashes, 2);
  assert.equal(result.superAdminCount, 2);
  assert.equal(result.logParameterMaxLength, -1);
  assert.equal(result.logParameterMaxLengthOnError, 0);
  assert.deepEqual(result.migrations, {
    exact: true, match: "git", orderMatches: true, expectedRows: 2, differingLocalHashes: 2,
    gitOnlyRows: 2, worktreeOnlyRows: 0, bothRows: 0,
    missingRows: 0, additionalRows: 0, duplicateRows: 0, divergentRows: 0,
  });
  assert.equal(calls, 1);
  assert.deepEqual(optionsSeen.env, { SystemRoot: "fixture", PGPASSWORD: secret });
  const sql = optionsSeen.input;
  assert.match(sql, /^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
  assert.match(sql, /transaction_read_only/);
  assert.match(sql, /\\if :identity_ok[\s\S]+\\if :catalog_ok[\s\S]+count\(/);
  assert.match(sql, /ROLLBACK;\s+\\echo :version_number/);
  assert.match(sql, /ORDER BY created_at, id/);
  assert.match(sql, /FROM public\.users WHERE role = 'SUPER_ADMIN'/);
  assert.match(sql, /pg_catalog\.pg_settings WHERE name = 'log_parameter_max_length'/);
  assert.match(sql, /pg_catalog\.pg_settings WHERE name = 'log_parameter_max_length_on_error'/);
  assert.equal([...sql.matchAll(/^SELECT /gm)].length, 3);
  assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|COMMIT)\b/);
});

const [first, second] = exactJournal;
for (const [name, journal, counts] of [
  ["missing", [first], { missingRows: 1 }],
  ["additional", [first, second, ["3000", "c".repeat(64)]], { additionalRows: 1 }],
  ["duplicate hash and timestamp", [first, first, second], { additionalRows: 1, duplicateRows: 1 }],
  ["duplicate hash at a different timestamp", [first, second, ["3000", first[1]]],
    { additionalRows: 1, duplicateRows: 1 }],
  ["duplicate timestamp with a different hash", [first, second, ["2000", "c".repeat(64)]],
    { additionalRows: 1, duplicateRows: 1 }],
  ["divergent hash with equal totals", [first, ["2000", "c".repeat(64)]], { divergentRows: 1 }],
  ["swapped hashes with equal totals", [["1000", second[1]], ["2000", first[1]]], { divergentRows: 2 }],
  ["changed timestamp with equal totals", [first, ["3000", second[1]]], { missingRows: 1, additionalRows: 1 }],
  ["null timestamp", [first, [null, second[1]]], { missingRows: 1, additionalRows: 1 }],
  ["unordered timestamps", [second, first], { orderMatches: false }],
]) {
  test(`detects ${name}`, () => {
    const { result } = simulate({}, makeStdout(journal));
    assert.equal(result.ok, false);
    assert.equal(result.superAdminCount, 0);
    assert.equal(result.migrations.exact, false);
    assert.equal(result.migrations.match, "mismatch");
    for (const [key, value] of Object.entries({ missingRows: 0, additionalRows: 0,
      duplicateRows: 0, divergentRows: 0, ...counts })) assert.equal(result.migrations[key], value);
    assert.doesNotMatch(JSON.stringify(result), /[a-f0-9]{64}/);
  });
}

test("rejects a missing or inconsistent local migration journal before launch", () => {
  for (const loadMigrations of [
    () => { throw new Error(secret); },
    () => [],
    () => [...expected].reverse(),
    () => [expected[0], { ...expected[1], gitHash: expected[0].gitHash }],
  ]) {
    const { result, calls } = simulate({ loadMigrations });
    assert.deepEqual(result, { ok: false, phase: "local-migrations" });
    assert.equal(calls, 0);
  }
});

test("matches the approved blobs and verifies worktree hashes against the installed Drizzle loader", () => {
  const variants = loadMigrationVariants();
  const installedDrizzle = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../drizzle/", import.meta.url)) });
  assert.deepEqual(variants.map(({ folderMillis, worktreeHash }) => ({ folderMillis, hash: worktreeHash })),
    installedDrizzle.map(({ folderMillis, hash }) => ({ folderMillis, hash })));
  const journal = variants.map(({ folderMillis, gitHash }) => [String(folderMillis), gitHash]);
  const { result, calls } = simulate({ loadMigrations: undefined }, makeStdout(journal));
  assert.equal(calls, 1);
  assert.equal(result.migrations.exact, true);
  assert.equal(result.journalRows, 17);
});

test("rejects SQL and journal differences beyond line endings", () => {
  const journal = Buffer.from(JSON.stringify({ entries: Array.from({ length: 17 }, (_, idx) =>
    ({ tag: "0000_fixture", when: idx + 1 })) }));
  const readGit = (path) => path.endsWith(".json") ? journal : Buffer.from("SELECT 1;\n");
  assert.throws(() => loadMigrationVariants({ readGit, readLocal: (path) =>
    path.endsWith(".json") ? journal : Buffer.from("SELECT 2;\r\n") }), /beyond line endings/);
  assert.throws(() => loadMigrationVariants({ readGit, readLocal: (path) =>
    path.endsWith(".json") ? Buffer.from("{}") : readGit(path) }), /beyond line endings/);
});

const worktreeJournal = expected.map(({ folderMillis, worktreeHash }) => [String(folderMillis), worktreeHash]);
for (const [name, variants, journal, counts] of [
  ["worktree", expected, worktreeJournal, [0, 2, 0]],
  ["both", expected.map((entry) => ({ ...entry, worktreeHash: entry.gitHash })), exactJournal, [0, 0, 2]],
  ["mixed-line-endings", expected, [first, worktreeJournal[1]], [1, 1, 0]],
  ["git", [expected[0], { ...expected[1], worktreeHash: expected[1].gitHash }], exactJournal, [1, 0, 1]],
]) {
  test(`classifies ${name} precisely`, () => {
    const { result } = simulate({ loadMigrations: () => variants }, makeStdout(journal));
    assert.equal(result.ok, name !== "mixed-line-endings");
    assert.equal(result.migrations.exact, result.ok);
    assert.equal(result.migrations.match, name);
    const { gitOnlyRows, worktreeOnlyRows, bothRows } = result.migrations;
    assert.deepEqual([gitOnlyRows, worktreeOnlyRows, bothRows], counts);
  });
}

test("requires numeric logging settings in the sanitized result", () => {
  const stdout = makeStdout(exactJournal).replace('"logParameterMaxLength":-1', '"logParameterMaxLength":"1kB"');
  assert.deepEqual(simulate({}, stdout).result, { ok: false, phase: "verification" });
});

test("rejects malformed output and output without the post-rollback marker", () => {
  for (const stdout of [
    makeStdout(exactJournal, -1),
    makeStdout([[1000, secret]]),
    makeStdout(exactJournal).split("\r\n")[0],
  ]) {
    assert.deepEqual(simulate({}, stdout).result, { ok: false, phase: "verification" });
  }
});

test("rejects missing approval flag, unsafe config and CA mismatch before launch", () => {
  for (const override of [
    { args: [] },
    { read: () => "NEON_PASSWORD=\n" },
    { read: () => "NEON_PASSWORD=synthetic\nPGHOST=wrong\n" },
    { verifyCa: undefined },
    { exists: () => true },
  ]) {
    const value = simulate(override);
    assert.equal(value.result.ok, false);
    assert.equal(value.calls, 0);
  }
});

test("returns only a fixed phase on driver errors or missing verification results", () => {
  assert.deepEqual(simulate({ launch: () => ({ status: 3, stderr: secret }) }).result,
    { ok: false, phase: "psql" });
  assert.deepEqual(simulate({ launch: () => { throw new Error(secret); } }).result,
    { ok: false, phase: "psql" });
  assert.deepEqual(simulate({ launch: () => ({ status: 0, stdout: "" }) }).result,
    { ok: false, phase: "verification" });
});

const loggingFixture = {
  parameters: {
    log_parameter_max_length: [true, "00000", "0"],
    log_parameter_max_length_on_error: [false, "00000", "0"],
    log_error_verbosity: [true, "00000", "terse"],
  },
  pgAudit: { extensionInstalled: false, sessionLogging: null, objectAuditRoleConfigured: null, logParameters: null },
};

function simulateLogging(stdout) {
  return simulate({
    args: ["--check-logging-permissions"],
    loadMigrations: () => assert.fail("logging must not load migrations"),
  }, stdout);
}

function loggingStdout(payload) {
  return JSON.stringify(payload) + "\r\nROLLBACK\r\nlogging_rollback_confirmed\r\n";
}

test("logging mode uses one pinned connection, three local settings and a confirmed rollback", () => {
  const { result, optionsSeen, calls } = simulateLogging(loggingStdout(loggingFixture));
  assert.equal(calls, 1);
  assert.equal(result.ok, true);
  assert.equal(result.identityVerified, true);
  assert.equal(result.readOnly, true);
  assert.equal(result.rollbackConfirmed, true);
  assert.deepEqual(result.parameters.log_parameter_max_length_on_error,
    { hasSetPrivilege: false, status: "applied", effective: "0" });
  assert.deepEqual(result.pgAudit, loggingFixture.pgAudit);
  const sql = optionsSeen.input;
  assert.match(sql, /^BEGIN READ ONLY;[\s\S]+\\if :identity_ok/);
  assert.equal([...sql.matchAll(/^SAVEPOINT logging_setting;$/gm)].length, 3);
  assert.equal([...sql.matchAll(/^ROLLBACK TO SAVEPOINT logging_setting;$/gm)].length, 3);
  assert.equal([...sql.matchAll(/pg_catalog\.has_parameter_privilege/g)].length, 3);
  for (const [name, [, , value]] of Object.entries(loggingFixture.parameters)) {
    assert.ok(sql.includes(`SET LOCAL ${name} = '${value}';\n\\set state_${name} :SQLSTATE`));
  }
  assert.match(sql, /ROLLBACK;\s+\\echo logging_rollback_confirmed/);
  assert.doesNotMatch(sql, /__drizzle_migrations|public\.users|\b(?:INSERT|UPDATE|COMMIT)\b/);
});

test("logging mode sanitizes failures and distinguishes permission denial from effective value", () => {
  const payload = structuredClone(loggingFixture);
  payload.parameters.log_parameter_max_length = [false, "42501", "0"];
  payload.parameters.log_parameter_max_length_on_error = [true, "00000", secret];
  payload.parameters.log_error_verbosity = [true, "58000", "default"];
  payload.pgAudit = { extensionInstalled: true, sessionLogging: true, objectAuditRoleConfigured: true,
    logParameters: true, extra: secret };
  const { result } = simulateLogging(loggingStdout(payload));
  assert.equal(result.ok, false);
  assert.equal(result.phase, "logging-settings");
  assert.equal(result.rollbackConfirmed, true);
  assert.deepEqual(result.parameters, {
    log_parameter_max_length: { hasSetPrivilege: false, status: "permission-denied", effective: "0" },
    log_parameter_max_length_on_error: { hasSetPrivilege: true, status: "value-mismatch", effective: null },
    log_error_verbosity: { hasSetPrivilege: true, status: "set-failed", effective: null },
  });
  assert.equal(result.pgAudit.logParameters, true);
});

test("logging mode requires the rollback tag and rejects identity failure or malformed output", () => {
  assert.deepEqual(simulateLogging("logging_identity_rejected\n").result, { ok: false, phase: "identity" });
  for (const stdout of [
    loggingStdout(loggingFixture).replace("ROLLBACK\r\n", ""),
    loggingStdout(loggingFixture).replace("logging_rollback_confirmed", ""),
    loggingStdout({ ...loggingFixture, pgAudit: { ...loggingFixture.pgAudit, logParameters: secret } }),
    "{}\nROLLBACK\nlogging_rollback_confirmed",
  ]) {
    assert.deepEqual(simulateLogging(stdout).result, { ok: false, phase: "verification" });
  }
});

const diagnosticFixture = {
  loggingOk: true, loggingAttemptsOk: true, pgAuditInstalled: false,
  loggingSetStates: { log_parameter_max_length: "42501", log_parameter_max_length_on_error: "00000",
    log_error_verbosity: "00000" },
  loggingSettings: {
    log_parameter_max_length: "-1", log_parameter_max_length_on_error: "0", log_error_verbosity: "terse",
    log_min_error_statement: "error", log_duration: "off", log_statement: "none",
    log_min_duration_statement: "-1", log_min_duration_sample: "-1", log_transaction_sample_rate: "0",
    debug_print_plan: "off", shared_preload_libraries: "neon,pg_stat_statements",
    session_preload_libraries: "", local_preload_libraries: "",
  },
};

function simulateDiagnostic(stdout) {
  return simulate({
    args: ["--diagnose-logging"],
    loadMigrations: () => assert.fail("diagnostic must not load migrations"),
  }, stdout);
}

test("logging diagnostic accepts the write policy with an immaterial SET denial", () => {
  const { result, optionsSeen, calls } = simulateDiagnostic(loggingStdout(diagnosticFixture));
  assert.equal(calls, 1);
  assert.equal(result.ok, true);
  assert.equal(result.rollbackConfirmed, true);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.deniedSetLocal, ["log_parameter_max_length"]);
  assert.deepEqual(result.preloads.session_preload_libraries, { status: "empty" });
  const sql = optionsSeen.input;
  assert.match(sql, /^BEGIN READ ONLY;[\s\S]+\\if :identity_ok[\s\S]+SET LOCAL/);
  assert.equal([...sql.matchAll(/^ROLLBACK TO SAVEPOINT bootstrap_logging;$/gm)].length, 3);
  assert.match(sql, /ROLLBACK;\s+\\echo logging_rollback_confirmed/);
  assert.doesNotMatch(sql, /__drizzle_migrations|public\.users|\\bind|bcrypt|\b(?:INSERT|UPDATE|COMMIT)\b/);
});

test("logging diagnostic collects simultaneous blockers and sanitizes unknown libraries", () => {
  const payload = structuredClone(diagnosticFixture);
  payload.loggingOk = false;
  payload.loggingSetStates.log_error_verbosity = "42501";
  Object.assign(payload.loggingSettings, {
    log_error_verbosity: "default", log_duration: 0, log_statement: "all",
    log_transaction_sample_rate: "0.1", debug_print_plan: "on",
    shared_preload_libraries: `neon,$libdir/custom_1,/private/${secret},custom_1`,
    session_preload_libraries: null, "pgaudit.log_parameter": "on",
  });
  const { result } = simulateDiagnostic(loggingStdout(payload));
  assert.equal(result.ok, false);
  assert.deepEqual(result.blockers.map(({ diagnostic }) => [diagnostic.control, diagnostic.category]), [
    ["log_error_verbosity", "permission-denied"], ["log_duration", "invalid-result"],
    ["shared_preload_libraries", "unknown-module"], ["session_preload_libraries", "not-visible"],
    ["pgaudit.log_parameter", "incompatible-value"], ["debug_print_plan", "incompatible-value"],
    ["log_statement", "incompatible-value"], ["log_transaction_sample_rate", "incompatible-value"],
  ]);
  assert.deepEqual(result.preloads, {
    shared_preload_libraries: { status: "unknown-module", names: ["custom_1"], omitted: 1 },
    session_preload_libraries: { status: "not-visible" },
    local_preload_libraries: { status: "empty" },
  });
  assert.doesNotMatch(JSON.stringify(result), /\/private\/|\$libdir/);
});

test("logging diagnostic requires verified identity, result and rollback tag", () => {
  assert.deepEqual(simulateDiagnostic("logging_identity_rejected\n").result, { ok: false, phase: "identity" });
  for (const stdout of [loggingStdout(diagnosticFixture).replace("ROLLBACK\r\n", ""), "{invalid}\nROLLBACK\nlogging_rollback_confirmed"]) {
    assert.deepEqual(simulateDiagnostic(stdout).result, { ok: false, phase: "verification" });
  }
});
