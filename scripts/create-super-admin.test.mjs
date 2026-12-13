import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runBootstrap } from "./create-super-admin.mjs";

const approved = { host: "ep-rapid-mud-bhma9m9r.c-10.eu-central-1.aws.neon.tech", database: "neondb", user: "neondb_owner" };
test("the local policy in the script matches the independently approved target", () => {
  const source = readFileSync(new URL("./create-super-admin.mjs", import.meta.url), "utf8");
  assert.ok(source.includes(
    `const productionTarget = { host: "${approved.host}", database: "${approved.database}", user: "${approved.user}" };`,
  ));
});
const url = `postgresql://neondb_owner:synthetic-db-secret@${approved.host}/neondb?sslmode=verify-full`;
const password = "🙂".repeat(18);

async function scenario({ override = {}, target = approved, socket = {}, identity = {}, stop, failure } = {}) {
  const calls = [], output = [];
  let connections = 0;
  const client = {
    connection: { stream: {
      encrypted: true, authorized: true,
      getPeerCertificate: () => ({ subjectaltname: "DNS:" + approved.host }),
      ...socket,
    } },
    async connect() { connections++; },
    async end() {},
    async query(sql) {
      calls.push(sql);
      if (failure && sql.startsWith(failure)) throw new Error(url + password);
      if (sql.startsWith("select current_database")) {
        return { rows: [{ database: approved.database, role: approved.user, login_role: approved.user, ...identity }] };
      }
      return { rowCount: Number(Boolean(stop && sql.startsWith(stop))) };
    },
  };
  const code = await runBootstrap({
    env: { BOOTSTRAP_DATABASE_URL: url, SUPER_ADMIN_EMAIL: "admin@example.test", SUPER_ADMIN_PASSWORD: password, ...override },
    approved: target,
    createClient: (config) => {
      assert.equal(config.host, approved.host);
      assert.equal(config.ssl.servername, approved.host);
      assert.equal(config.ssl.rejectUnauthorized, true);
      return client;
    },
    parseEmail: (value) => value,
    hashPassword: async () => "synthetic-hash",
    output: { log: (value) => output.push(value), error: (value) => output.push(value) },
  });
  for (const secret of [url, "synthetic-db-secret", password, "synthetic-hash", "admin@example.test"]) {
    assert.ok(output.every((line) => !line.includes(secret)));
  }
  return { code, calls, output, connections };
}

for (const [label, override, target] of [
  ["missing dedicated URL", { BOOTSTRAP_DATABASE_URL: undefined }],
  ["generic URL cannot substitute", { BOOTSTRAP_DATABASE_URL: undefined, DATABASE_URL: url }],
  ["unapproved target", {}, { ...approved, host: null }],
  ["unexpected host", { BOOTSTRAP_DATABASE_URL: url.replace("ep-rapid-mud-bhma9m9r", "ep-other") }],
  ["pooled host", { BOOTSTRAP_DATABASE_URL: url.replace("ep-rapid-mud-bhma9m9r", "ep-rapid-mud-bhma9m9r-pooler") }],
  ["unexpected region", { BOOTSTRAP_DATABASE_URL: url.replace("eu-central-1", "us-east-2") }],
  ["incorrect database", { BOOTSTRAP_DATABASE_URL: url.replace("/neondb?", "/other?") }],
  ["incorrect role", { BOOTSTRAP_DATABASE_URL: url.replace("neondb_owner", "other") }],
  ["unsafe TLS mode", { BOOTSTRAP_DATABASE_URL: url.replace("verify-full", "require") }],
  ["duplicate TLS mode", { BOOTSTRAP_DATABASE_URL: url + "&sslmode=disable" }],
  ["unapproved connection option", { BOOTSTRAP_DATABASE_URL: url + "&options=unexpected" }],
  ["short password", { SUPER_ADMIN_PASSWORD: "short" }],
  ["Unicode password over 72 bytes", { SUPER_ADMIN_PASSWORD: "🙂".repeat(19) }],
]) {
  test(label, async () => {
    const result = await scenario({ override, target });
    assert.equal(result.code, 1);
    assert.equal(result.connections, 0);
    assert.deepEqual(result.calls, []);
  });
}

for (const [label, options] of [
  ["unencrypted socket", { socket: { encrypted: false } }],
  ["untrusted certificate", { socket: { authorized: false } }],
  ["certificate for a different host", { socket: { getPeerCertificate: () => ({ subjectaltname: "DNS:other.neon.tech" }) } }],
  ["PostgreSQL database mismatch", { identity: { database: "other" } }],
  ["PostgreSQL role mismatch", { identity: { role: "other" } }],
  ["PostgreSQL login role mismatch", { identity: { login_role: "other" } }],
  ["existing super admin", { stop: "select 1 from public.users where role" }],
  ["duplicate email", { stop: "select 1 from public.users where email_normalized" }],
  ["failed query rolls back and redacts error", { failure: "select 1 from public.users where role" }],
]) {
  test(label, async () => {
    const result = await scenario(options);
    assert.equal(result.code, 1);
    assert.equal(result.connections, 1);
    assert.ok(!result.calls.some((sql) => sql.startsWith("insert") || sql === "COMMIT"));
    if (options.stop || options.failure) assert.equal(result.calls.at(-1), "ROLLBACK");
    else assert.ok(!result.calls.some((sql) => sql.startsWith("BEGIN")));
  });
}

test("Unicode password at 72 bytes succeeds after TLS and identity checks", async () => {
  const result = await scenario();
  assert.equal(result.code, 0);
  assert.match(result.calls[0], /^select current_database/);
  assert.equal(result.calls[1], "BEGIN ISOLATION LEVEL SERIALIZABLE");
  assert.match(result.calls.at(-2), /^insert into public.users/);
  assert.equal(result.calls.at(-1), "COMMIT");
});

test("ambiguous COMMIT does not retry", async () => {
  const result = await scenario({ failure: "COMMIT" });
  assert.equal(result.code, 1);
  assert.equal(result.calls.filter((sql) => sql === "COMMIT").length, 1);
  assert.equal(result.calls.filter((sql) => sql.startsWith("insert")).length, 1);
  assert.match(result.output[0], /read-only/);
});
