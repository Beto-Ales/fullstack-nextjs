import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";

import {
  checkDatabaseState, expectedJournal, migrationsFolder, readDatabaseState, schemaFingerprint,
} from "./db-inspection.mjs";

/**
 * Ensayo acotado de las migraciones del repositorio en PostgreSQL desechables.
 * Se usa para comprobar la compatibilidad con la versión mayor del destino alojado
 * (Neon 18.7) y comparar el catálogo contra la línea base local PostgreSQL 15.
 * No toca los servicios persistentes DEV/TEST ni escribe en Neon.
 */

const exec = promisify(execFile);
const OWNER_LABEL = "fullstack-nextjs.postgres-major";
const DATABASE = "neondb";
const ROLE = "postgres";
const IMAGES = { 15: "postgres:15", 18: "postgres:18.7" };
const DATA_DIRS = { 15: "/var/lib/postgresql/data", 18: "/var/lib/postgresql" };
const HEAD_TAG = "0016_habitual_reservation_provenance";
const RESERVED_PORTS = new Set([5432, 5433]);
const PERSISTENT_CONTAINERS = ["fullstack_nextjs_postgres_dev", "fullstack_nextjs_postgres_test"];
const ADVISORY_LOCK = 903000042;
const secrets = [];
const checks = [];

function remember(value) {
  if (value) secrets.push(value);
  return value;
}

function redact(text) {
  let result = String(text ?? "");
  for (const secret of secrets) result = result.split(secret).join("[redactado]");
  return result;
}

function check(id, condition, detail = "comprobación fallida") {
  if (!condition) throw new Error(`${id}: ${detail}`);
  checks.push(id);
  console.log(`[compat] OK ${id}`);
}

function note(message) {
  console.log(`[compat] INFO ${message}`);
}

function warn(message) {
  console.log(`[compat] AVISO ${message}`);
}

async function docker(args, options = {}) {
  const { stdout } = await exec("docker", args, { timeout: 60_000, windowsHide: true, ...options });
  return stdout.trim();
}

async function inspectContainer(id) {
  try {
    return JSON.parse(await docker(["inspect", "--type=container", id]))[0];
  } catch {
    throw new Error("No se pudo verificar el contenedor PostgreSQL desechable en Docker.");
  }
}

async function persistentState() {
  try {
    return await docker(["inspect", "--type=container", "--format",
      "{{.Name}} {{.State.StartedAt}} {{.State.Running}}", ...PERSISTENT_CONTAINERS]);
  } catch {
    return null;
  }
}

function publishedPort(container) {
  const bindings = container.NetworkSettings?.Ports?.["5432/tcp"];
  const port = Number(bindings?.[0]?.HostPort);
  return {
    port,
    valid: container.State?.Running === true && bindings?.length === 1 && bindings[0].HostIp === "127.0.0.1"
      && Number.isInteger(port) && port >= 1024 && port <= 65535 && !RESERVED_PORTS.has(port),
  };
}

function assertOwnedContainer(container, { name, major, runId }) {
  const labels = container?.Config?.Labels;
  const mounts = container?.Mounts ?? [];
  const { valid } = publishedPort(container);
  if (!/^[0-9a-f]{64}$/.test(container?.Id ?? "") || container.Name !== `/${name}`
    || container.Config.Image !== IMAGES[major]
    || labels?.[OWNER_LABEL] !== runId || labels?.[`${OWNER_LABEL}.major`] !== String(major)
    || container.HostConfig?.AutoRemove !== true
    || !Object.hasOwn(container.HostConfig?.Tmpfs ?? {}, DATA_DIRS[major])
    || mounts.some((mount) => mount.Type !== "tmpfs" || mount.Destination !== DATA_DIRS[major])
    || !valid) {
    throw new Error("El recurso Docker no pertenece a este ensayo de versión mayor.");
  }
}

async function waitForPostgres(containerId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      await docker(["exec", containerId, "pg_isready", "-q", "-h", "127.0.0.1", "-U", ROLE, "-d", DATABASE]);
      return;
    } catch {
      await delay(400);
    }
  }
  throw new Error("PostgreSQL desechable no estuvo disponible a tiempo.");
}

async function waitForRemoval(name) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const names = await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
      if (!names.split(/\r?\n/).includes(name)) return true;
    } catch {
      return false;
    }
    await delay(250);
  }
  return false;
}

function emptyCatalog(state) {
  return !state.identity.journalExists && state.journal.length === 0
    && JSON.stringify(state.catalog) === JSON.stringify([["schema", "public", ""]]);
}

async function runMajor(major, runId) {
  const image = IMAGES[major];
  const name = `fullstack-nextjs-pg${major}-${runId}`;
  const password = remember(randomBytes(32).toString("hex"));
  let containerId;
  let client;
  try {
    try {
      containerId = await docker(["run", "--detach", "--rm", "--pull", "never", "--name", name,
        "--label", `${OWNER_LABEL}=${runId}`, "--label", `${OWNER_LABEL}.major=${major}`,
        "--tmpfs", `${DATA_DIRS[major]}:rw`, "--publish", "127.0.0.1::5432",
        "--env", `POSTGRES_DB=${DATABASE}`, "--env", `POSTGRES_USER=${ROLE}`, "--env", "POSTGRES_PASSWORD",
        image], { env: { ...process.env, POSTGRES_PASSWORD: password } });
    } catch {
      throw new Error(`No se pudo crear PostgreSQL ${major} desechable. Comprueba Docker y ejecuta docker pull ${image}.`);
    }
    const container = await inspectContainer(containerId);
    assertOwnedContainer(container, { name, major, runId });
    const { port } = publishedPort(container);
    await waitForPostgres(containerId);

    const connectionString = remember(`postgresql://${ROLE}:${password}@127.0.0.1:${port}/${DATABASE}`);
    client = new Client({ connectionString, ssl: false, connectionTimeoutMillis: 5_000, query_timeout: 120_000 });
    await client.connect();

    const empty = await readDatabaseState(client, { database: DATABASE, major });
    const systemId = empty.identity.systemId;
    check(`${major}-fresh-database`, emptyCatalog(empty), "la base desechable no está vacía antes de migrar");

    const expected = expectedJournal();
    check(`${major}-migration-source`, expected.length === 17 && expected.at(-1).tag === HEAD_TAG,
      `el repositorio aporta ${expected.length} migraciones y espera ${HEAD_TAG}`);

    await migrate(drizzle(client), { migrationsFolder });

    const migrated = await readDatabaseState(client, { database: DATABASE, major, systemId });
    const report = checkDatabaseState(migrated, {});
    check(`${major}-journal-exact`, report.last === HEAD_TAG && report.pending !== null && report.pending.length === 0,
      JSON.stringify(report.errors));
    check(`${major}-journal-rows`, migrated.journal.length === expected.length
      && migrated.journal.every((row, index) => row.hash === expected[index].hash && row.when === expected[index].when),
      "el journal no coincide fila a fila con el repositorio");
    const fingerprint = schemaFingerprint(migrated.catalog);
    note(`major=${major} server=${migrated.identity.version} imagen=${image} journal=${migrated.journal.length} `
      + `última=${report.last} huella=${fingerprint.slice(0, 12)}… `
      + `línea-base=${report.errors.length === 0 ? "idéntica" : "divergente"}`);

    await client.query("begin");
    const lock = (await client.query("select pg_try_advisory_xact_lock($1) as ok", [ADVISORY_LOCK])).rows[0].ok;
    await client.query("set local statement_timeout = '5s'");
    const localTimeout = (await client.query("show statement_timeout")).rows[0].statement_timeout;
    await client.query("rollback");
    const sessionTimeout = (await client.query("show statement_timeout")).rows[0].statement_timeout;
    check(`${major}-advisory-xact-lock`, lock === true, "el bloqueo asesor transaccional no se adquirió");
    check(`${major}-set-local-scoped`, localTimeout === "5s", `statement_timeout local=${localTimeout}`);
    check(`${major}-rollback-restores-session`, sessionTimeout !== "5s", `statement_timeout tras rollback=${sessionTimeout}`);

    return { major, image, server: migrated.identity.version, catalog: migrated.catalog, fingerprint,
      journal: migrated.journal };
  } finally {
    if (client) await client.end().catch(() => {});
    if (containerId) {
      const own = await inspectContainer(containerId).catch(() => null);
      if (own) {
        assertOwnedContainer(own, { name, major, runId });
        await docker(["stop", "--time", "3", own.Id]).catch(() => {});
      }
      check(`${major}-container-removed`, await waitForRemoval(name), `el contenedor ${name} sigue presente`);
    }
  }
}

function inventory(catalog) {
  const byKind = new Map();
  for (const [kind, name, definition] of catalog) {
    if (!byKind.has(kind)) byKind.set(kind, new Map());
    byKind.get(kind).set(name, definition);
  }
  return byKind;
}

function kindCounts(catalog) {
  const counts = {};
  for (const [kind] of catalog) counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
}

function compareCatalogs(reference, target) {
  const left = inventory(reference.catalog);
  const right = inventory(target.catalog);
  const kinds = [...new Set([...left.keys(), ...right.keys()])].sort();
  const added = [];
  const removed = [];
  const changed = [];
  for (const kind of kinds) {
    const a = left.get(kind) ?? new Map();
    const b = right.get(kind) ?? new Map();
    for (const name of b.keys()) if (!a.has(name)) added.push({ kind, name });
    for (const name of a.keys()) if (!b.has(name)) removed.push({ kind, name });
    for (const [name, definition] of a) {
      const other = b.get(name);
      if (other !== undefined && other !== definition) changed.push({ kind, name, from: definition, to: other });
    }
  }
  return { added, removed, changed, kinds };
}

function truncate(value, limit = 160) {
  const text = String(value ?? "").replace(/\s+/g, " ");
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

async function main(argv = process.argv) {
  const requested = argv.slice(2);
  const majors = requested.length === 0 ? ["15", "18"] : requested;
  for (const major of majors) {
    if (!Object.hasOwn(IMAGES, major)) {
      throw new Error("Uso: node scripts/rehearse-postgres-major.mjs [15] [18]");
    }
  }
  if (majors.length !== 2) throw new Error("Se requieren dos versiones mayores: referencia y destino.");

  const runId = randomBytes(16).toString("hex");
  const persistentBefore = await persistentState();
  const results = [];
  for (const major of majors) results.push(await runMajor(Number(major), runId));
  const [reference, target] = results;

  check("journal-identical-across-majors", JSON.stringify(reference.journal) === JSON.stringify(target.journal),
    "el journal difiere entre versiones mayores");

  const comparison = compareCatalogs(reference, target);
  note(`inventario ${reference.major}: ${JSON.stringify(kindCounts(reference.catalog))}`);
  note(`inventario ${target.major}: ${JSON.stringify(kindCounts(target.catalog))}`);
  check("catalog-names-identical", comparison.added.length === 0 && comparison.removed.length === 0,
    `añadidos=${JSON.stringify(comparison.added.slice(0, 10))} eliminados=${JSON.stringify(comparison.removed.slice(0, 10))}`);

  if (reference.fingerprint === target.fingerprint) {
    note(`huella común ${reference.fingerprint.slice(0, 12)}… (catálogo idéntico byte a byte)`);
  } else {
    warn(`huellas distintas ${reference.fingerprint.slice(0, 12)}… / ${target.fingerprint.slice(0, 12)}… `
      + `con ${comparison.changed.length} definiciones reformateadas`);
    for (const { kind, name, from, to } of comparison.changed.slice(0, 12)) {
      warn(`  ${kind} ${name}`);
      warn(`    ${reference.major}: ${truncate(from)}`);
      warn(`    ${target.major}: ${truncate(to)}`);
    }
    if (comparison.changed.length > 12) warn(`  … y ${comparison.changed.length - 12} más`);
  }

  check("persistent-services-untouched", persistentBefore === (await persistentState()),
    "los servicios persistentes DEV/TEST cambiaron de estado durante el ensayo");

  console.log(`[compat] Resumen: ${checks.length} comprobaciones, PostgreSQL ${reference.server} y ${target.server}, `
    + `journal ${target.journal.length} entradas, objetos ${comparison.kinds.length} tipos, `
    + `definiciones reformateadas ${comparison.changed.length}.`);
  process.exitCode = comparison.changed.length === 0 ? 0 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => { process.exitCode ??= 0; },
    (error) => {
      console.error(`[compat] ERROR ${redact(error?.message ?? error)}`);
      process.exitCode = 1;
    },
  );
}
