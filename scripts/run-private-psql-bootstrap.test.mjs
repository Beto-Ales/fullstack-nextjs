import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcrypt";

import { runPrivateBootstrap } from "./run-private-psql-bootstrap.mjs";

const password = "Prueba con ñ, 🔐 y símbolos \\'";
const dbSecret = "contraseña Neon ficticia";
const email = " o'neil+demo@Example.test ";
const normalizedEmail = "o'neil+demo@example.test";
const hash = "$2b$12$" + "a".repeat(53);
const gitHash = "b".repeat(64);
const worktreeHash = "c".repeat(64);
const migrations = [{ folderMillis: 1000, gitHash, worktreeHash }];
const loggingSettings = {
  log_parameter_max_length_on_error: "0", log_error_verbosity: "terse",
  log_parameter_max_length: "0", log_statement: "none", log_min_duration_statement: "-1",
  log_min_duration_sample: "-1", log_statement_sample_rate: "1", log_transaction_sample_rate: "0",
  log_duration: "off", log_min_error_statement: "panic", debug_print_plan: "off",
  shared_preload_libraries: "neon,pg_stat_statements", session_preload_libraries: "", local_preload_libraries: "",
};
const setup = {
  identity: true, transactionOk: true, loggingOk: true, loggingAttemptsOk: true,
  loggingSetStates: { log_parameter_max_length: "00000", log_parameter_max_length_on_error: "00000",
    log_error_verbosity: "00000" },
  loggingSettings, pgAuditInstalled: false,
  usersTableOk: true, journal: [["1000", gitHash]], hasSuperAdmin: false,
};
const responses = ["t", JSON.stringify(setup), "t", "INSERT 0 1", "t", "COMMIT", "bootstrap_commit_end"];
const neonPreloads = [
  "timescaledb", "pg_cron", "pg_partman_bgw", "rag_bge_small_en_v15",
  "rag_jina_reranker_v1_tiny_en", "lakebase_vector", "lakebase_text",
];

async function simulate({ lines = responses, finishCode = 0, ...overrides } = {}) {
  let launches = 0;
  let closes = 0;
  let finishCalls = 0;
  let conninfo;
  let childEnv;
  const commands = [];
  const output = [...lines];
  const result = await runPrivateBootstrap({
    args: ["--create-super-admin"], root: "C:/fixture",
    env: { SystemRoot: "fixture", PGHOSTADDR: "wrong", DATABASE_URL: "wrong", PGPASSWORD: "inherited" },
    exists: (path) => path.endsWith("psql.exe"),
    read: (path) => typeof path === "string" ? Buffer.from("fake ca") : `NEON_PASSWORD=${dbSecret}\n`,
    verifyCa: () => true,
    loadMigrations: () => migrations,
    readAccount: () => ({ email, password }),
    hashPassword: (value, cost) => {
      assert.equal(value, password);
      assert.equal(cost, 12);
      return hash;
    },
    launch: (_exe, args, options) => {
      launches++;
      childEnv = { ...options.env };
      conninfo = args[args.indexOf("--dbname") + 1];
      for (const secret of [password, hash, dbSecret, normalizedEmail]) {
        assert.ok(!args.join(" ").includes(secret));
      }
      assert.ok(args.includes("ON_ERROR_STOP=1"));
      return {
        send: (command) => commands.push(command),
        line: async () => output.shift(),
        finish: async () => {
          finishCalls++;
          return finishCode;
        },
        close: async () => { closes++; },
      };
    },
    ...overrides,
  });
  for (const secret of [password, hash, dbSecret, normalizedEmail, gitHash, worktreeHash]) {
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  return { result, launches, closes, finishCalls, conninfo, childEnv, commands };
}

test("accepts the seven observed Neon preloads with only the native parameter limit denied", async () => {
  const neon = {
    ...setup,
    loggingSetStates: { ...setup.loggingSetStates, log_parameter_max_length: "42501" },
    loggingSettings: { ...loggingSettings, log_parameter_max_length: "-1",
      shared_preload_libraries: [loggingSettings.shared_preload_libraries, ...neonPreloads].join(","),
      session_preload_libraries: "", local_preload_libraries: "" },
  };
  const linesFor = (payload) => ["t", JSON.stringify(payload), ...responses.slice(2)];
  const accepted = await simulate({ lines: linesFor(neon) });
  assert.deepEqual(accepted.result, { ok: true, outcome: "commit-confirmed", created: 1 });

  const extra = { ...neon, loggingSettings: { ...neon.loggingSettings,
    shared_preload_libraries: neon.loggingSettings.shared_preload_libraries + ",lakebase_text_extra" } };
  const rejected = await simulate({ lines: linesFor(extra) });
  assert.deepEqual(rejected.result, { ok: false, outcome: "rejected", phase: "logging-unknown",
    diagnostic: { control: "shared_preload_libraries", category: "unknown-module" } });
  assert.doesNotMatch(rejected.commands.join(""), /\\bind|INSERT INTO|COMMIT;/);
});

test("checks the pinned target and orders gates, binding, verification and commit in a single session", async () => {
  const { result, conninfo, childEnv, commands, launches, closes, finishCalls } = await simulate();
  assert.deepEqual(result, { ok: true, outcome: "commit-confirmed", created: 1 });
  assert.equal(launches, 1);
  assert.equal(closes, 1);
  assert.equal(finishCalls, 1);
  assert.match(conninfo, /^host=ep-rapid-mud-bhma9m9r\.c-10\.eu-central-1\.aws\.neon\.tech port=5432 dbname=neondb user=neondb_owner /);
  assert.match(conninfo, /sslmode=verify-full .*sslrootcert=.*mozilla-ca-verified\.pem.* channel_binding=require/);
  assert.deepEqual(childEnv, { SystemRoot: "fixture", PGPASSWORD: dbSecret });
  const [identity, preparation, emailCheck, insert, verify, commit] = commands;
  assert.match(identity, /^SELECT .*current_database\(\) = 'neondb'[\s\S]+session_user = 'neondb_owner';/);
  assert.match(preparation, /^BEGIN ISOLATION LEVEL SERIALIZABLE READ WRITE;\nLOCK TABLE public\.users IN SHARE ROW EXCLUSIVE MODE NOWAIT;\nLOCK TABLE drizzle\.__drizzle_migrations IN SHARE MODE NOWAIT;\nSELECT /);
  for (const [name, target] of Object.entries({
    log_parameter_max_length: "0", log_parameter_max_length_on_error: "0", log_error_verbosity: "terse",
  })) {
    assert.ok(preparation.includes(`current_setting('${name}') <> '${target}' AS change_${name}`));
    assert.ok(preparation.includes(`\\if :change_${name}\nSAVEPOINT bootstrap_logging;\n\\set ON_ERROR_STOP off\n`
      + `SET LOCAL ${name} = '${target}';\n\\set state_${name} :SQLSTATE\n\\set ON_ERROR_STOP on\n`
      + "\\if :ERROR\nROLLBACK TO SAVEPOINT bootstrap_logging;\n\\endif\nRELEASE SAVEPOINT bootstrap_logging;"));
    assert.ok(preparation.includes(`:'state_${name}' IN ('00000', '42501')`));
  }
  assert.doesNotMatch(preparation, /\\bind|INSERT INTO/);
  const tokens = insert.match(/^\\bind (.+)$/m)[1].split(" ");
  assert.deepEqual(tokens.slice(0, 2).map((token) => Buffer.from(token, "base64").toString("utf8")),
    [normalizedEmail, hash]);
  assert.match(insert, /VALUES \(\$3, [\s\S]+decode\(\$1, 'base64'\)[\s\S]+decode\(\$2, 'base64'\)/);
  assert.ok(emailCheck.includes(`\\bind ${tokens[0]}\n\\g\n`));
  assert.ok(verify.includes(`\\bind ${tokens.join(" ")}\n\\g\n`));
  assert.match(verify, /count\(\*\) = 1[\s\S]+WHERE role = 'SUPER_ADMIN'/);
  assert.match(commit, /COMMIT;\n\\echo bootstrap_commit_end/);
  assert.ok(!commands.join("").includes(password));
  assert.ok(!commands.join("").includes(dbSecret));
});

test("bcrypt accepts Unicode and special characters locally at cost 12", async () => {
  let bcryptOutput;
  const { result, commands } = await simulate({
    hashPassword: async (value, cost) => {
      bcryptOutput = await bcrypt.hash(value, cost);
      return bcryptOutput;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(bcrypt.getRounds(bcryptOutput), 12);
  assert.equal(await bcrypt.compare(password, bcryptOutput), true);
  assert.doesNotMatch(commands.join(""), /\$2b\$/);
});

for (const [label, lines, phase, sent] of [
  ["wrong identity", ["f"], "identity", 1],
  ["lock failure or unsuccessful rollback to savepoint", ["t"], "transaction-setup", 2],
  ["wrong identity in transaction", ["t", JSON.stringify({ ...setup, identity: false })], "transaction-setup", 2],
  ["wrong transaction mode", ["t", JSON.stringify({ ...setup, transactionOk: false })], "transaction-setup", 2],
  ["ineffective error logging protection", ["t", JSON.stringify({ ...setup, loggingOk: false })], "logging-settings", 2],
  ["unexpected SET error after savepoint recovery", ["t", JSON.stringify({ ...setup, loggingAttemptsOk: false })],
    "logging-settings", 2],
  ["unexpected users trigger or table configuration", ["t", JSON.stringify({ ...setup, usersTableOk: false })], "users-table", 2],
  ["divergent journal", ["t", JSON.stringify({ ...setup, journal: [["1000", "wrong"]] })], "journal", 2],
  ["worktree-only journal", ["t", JSON.stringify({ ...setup, journal: [["1000", worktreeHash]] })], "journal", 2],
  ["existing administrator", ["t", JSON.stringify({ ...setup, hasSuperAdmin: true })], "existing-super-admin", 2],
  ["email conflict", [...responses.slice(0, 2), "f"], "email-check", 3],
]) {
  test(`rejects ${label} before sending an INSERT`, async () => {
    const { result, commands, launches, closes } = await simulate({ lines });
    const { diagnostic, ...summary } = result;
    assert.deepEqual(summary, { ok: false, outcome: "rejected", phase });
    if (phase === "logging-settings") assert.equal(diagnostic.category, "invalid-result");
    assert.equal(commands.length, sent);
    assert.doesNotMatch(commands.join(""), /INSERT|COMMIT/);
    if (sent < 3) assert.doesNotMatch(commands.join(""), /\\bind/);
    assert.equal(launches, 1);
    assert.equal(closes, 1);
  });
}

for (const [label, settings, blocker] of [
  ["zero native bind limit with statement logging active", { log_statement: "all" }, null],
  ["permission denial recovered and all statement logging inactive", { log_parameter_max_length: "-1" }, null],
  ["duration-only logging and disabled statement sampling", { log_parameter_max_length: "32", log_duration: "on",
    log_min_error_statement: "error", log_min_duration_sample: "0", log_statement_sample_rate: "0" }, null],
  ["statement logging", { log_parameter_max_length: "-1", log_statement: "mod" }, "logging-statements"],
  ["slow statements", { log_parameter_max_length: "-1", log_min_duration_statement: "500" }, "logging-statements"],
  ["sampled statements", { log_parameter_max_length: "-1", log_min_duration_sample: "100" }, "logging-statements"],
  ["sampled transactions", { log_parameter_max_length: "-1", log_transaction_sample_rate: "0.001" }, "logging-statements"],
  ["missing preload settings", { local_preload_libraries: undefined }, "logging-unknown"],
  ["unreviewed preload", { session_preload_libraries: dbSecret }, "logging-unknown"],
  ["missing native parameter limit", { log_parameter_max_length: undefined }, "logging-unknown"],
  ["pgAudit parameter logging", { session_preload_libraries: "pgaudit", "pgaudit.log": "write",
    "pgaudit.log_parameter": "on" }, "logging-pgaudit"],
  ["pgAudit configured without visible parameter controls", { session_preload_libraries: "pgaudit" }, "logging-pgaudit"],
  ["pgAudit without parameter capture", { session_preload_libraries: "pgaudit", "pgaudit.log": "write",
    "pgaudit.log_parameter": "off" }, null],
  ["auto_explain logs plans despite zero parameter limit", { "auto_explain.log_min_duration": "0",
    "auto_explain.log_parameter_max_length": "0" }, "logging-plans"],
  ["auto_explain loaded but inactive", { session_preload_libraries: '"$libdir/auto_explain"',
    "auto_explain.log_min_duration": "-1" }, null],
  ["native plan debugging", { debug_print_plan: "on" }, "logging-plans"],
]) {
  test(`logging policy: ${label}`, async () => {
    const lines = [responses[0], JSON.stringify({ ...setup, loggingSettings: { ...loggingSettings, ...settings } }),
      ...responses.slice(2)];
    const { result, commands, launches, closes } = await simulate({ lines });
    assert.equal(launches, 1);
    assert.equal(closes, 1);
    if (blocker) {
      assert.equal(result.ok, false);
      assert.equal(result.outcome, "rejected");
      assert.equal(result.phase, blocker);
      assert.ok(result.diagnostic.control && result.diagnostic.category);
      assert.doesNotMatch(commands.join(""), /\\bind|INSERT INTO|COMMIT;/);
    } else {
      assert.deepEqual(result, { ok: true, outcome: "commit-confirmed", created: 1 });
      assert.match(commands.join(""), /\\bind[\s\S]+INSERT INTO[\s\S]+COMMIT;/);
    }
  });
}

for (const [patch, control, category] of [
  [{ loggingSettings: { ...loggingSettings, shared_preload_libraries: null } }, "shared_preload_libraries", "not-visible"],
  [{ loggingSettings: { ...loggingSettings, session_preload_libraries: dbSecret } }, "session_preload_libraries", "unknown-module"],
  [{ loggingSettings: { ...loggingSettings, log_parameter_max_length: -1 } }, "log_parameter_max_length", "invalid-result"],
  [{ loggingSettings: null }, "pg_settings", "invalid-result"],
  [{
    loggingOk: false,
    loggingSetStates: { ...setup.loggingSetStates, log_error_verbosity: "42501" },
    loggingSettings: { ...loggingSettings, log_error_verbosity: "default" },
  }, "log_error_verbosity", "permission-denied"],
]) {
  test(`sanitizes diagnostic for ${control}: ${category}`, async () => {
    const { result, commands } = await simulate({ lines: ["t", JSON.stringify({ ...setup, ...patch })] });
    assert.deepEqual(result.diagnostic, { control, category });
    assert.doesNotMatch(commands.join(""), /\\bind|INSERT INTO|COMMIT;/);
  });
}

test("malformed psql JSON returns a fixed diagnostic without forwarding raw output", async () => {
  const { result } = await simulate({ lines: ["t", dbSecret] });
  assert.deepEqual(result, { ok: false, outcome: "rejected", phase: "transaction-setup",
    diagnostic: { control: "psql-setup-result", category: "invalid-result" } });
});

for (const [lines, phase] of [
  [responses.slice(0, 3), "insert"],
  [[...responses.slice(0, 3), "INSERT 0 0"], "insert"],
  [[...responses.slice(0, 4), "f"], "verify-insert"],
]) {
  test(`aborts after a failed ${phase} at line ${lines.length}`, async () => {
    const { result, commands, closes } = await simulate({ lines });
    assert.deepEqual(result, { ok: false, outcome: "transaction-aborted", phase });
    assert.doesNotMatch(commands.join(""), /COMMIT/);
    assert.equal(closes, 1);
  });
}

for (const [label, scenario] of [
  ["connection lost", { lines: responses.slice(0, 5) }],
  ["marker without a command tag", { lines: [...responses.slice(0, 5), "bootstrap_commit_end"] }],
  ["process failed", { finishCode: 3 }],
]) {
  test(`never retries an unconfirmed commit after ${label}`, async () => {
    const { result, commands, launches, closes } = await simulate(scenario);
    assert.deepEqual(result, { ok: false, outcome: "commit-uncertain" });
    assert.equal(launches, 1);
    assert.equal(closes, 1);
    assert.equal(commands.filter((command) => command.includes("COMMIT;")).length, 1);
  });
}

test("classifies a confirmed ROLLBACK tag after COMMIT as an aborted transaction", async () => {
  const { result, launches } = await simulate({
    lines: [...responses.slice(0, 5), "ROLLBACK", "bootstrap_commit_end"],
  });
  assert.deepEqual(result, { ok: false, outcome: "transaction-aborted", phase: "commit" });
  assert.equal(launches, 1);
});

test("rejects invalid account inputs, unmatched flags and untrusted CA before launch", async () => {
  for (const override of [
    { args: ["--create-super-admin", "postgres://wrong"] },
    { verifyCa: () => false },
    { readAccount: () => ({ email: "not an email", password }) },
    { readAccount: () => ({ email, password: "short" }) },
    { readAccount: () => ({ email, password: "🔐".repeat(19) }) },
    { hashPassword: () => dbSecret },
    { hashPassword: () => { throw new Error(dbSecret); } },
  ]) {
    const { result, launches } = await simulate(override);
    assert.equal(result.outcome, "rejected");
    assert.equal(launches, 0);
  }
});
