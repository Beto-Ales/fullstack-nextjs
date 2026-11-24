import { pathToFileURL } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";

import {
  catalogSql, checkDatabaseState, expectedJournal, journalSql, migrationsFolder, schemaFingerprint,
} from "./db-inspection.mjs";

/**
 * Migración inicial autorizada de una base Neon vacía (art_workshop/production/neondb).
 *
 * - No carga `.env` ni ningún archivo de entorno: solo usa variables del proceso actual.
 * - Exige endpoint directo de Neon (`*.neon.tech`, sin `-pooler`) y `sslmode=verify-full`.
 * - Acepta únicamente una base vacía o el resto reanudable de un intento fallido
 *   (esquema `drizzle` con journal vacío); el resto se rechaza.
 * - Aplica 0000–0016 con el migrador de Drizzle (una única transacción) y verifica journal,
 *   catálogo y huella contra el repositorio.
 * - No imprime cadenas de conexión, contraseñas ni parámetros sensibles.
 */

const HEAD_TAG = "0016_habitual_reservation_provenance";
const ALLOWED_PARAMETERS = new Set(["sslmode", "channel_binding", "connect_timeout"]);
const ALLOWED_CHANNEL_BINDING = new Set(["disable", "prefer"]);
const NEON_HOST = /^ep-[a-z0-9-]+(\.[a-z0-9-]+)+\.neon\.tech$/;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "host.docker.internal"]);
const COMPARED_VARIABLES = ["TEST_DATABASE_URL", "DEV_DATABASE_URL", "PERSISTENT_TEST_DATABASE_URL"];
const secrets = [];

function remember(value) {
  if (value) secrets.push(value);
  return value;
}

function redact(text) {
  let result = String(text ?? "");
  for (const secret of secrets) result = result.split(secret).join("[redactado]");
  return result;
}

function fail(message) {
  throw new Error(message);
}

function requireVariable(env, name) {
  const value = env[name];
  if (!value) fail(`Falta ${name}.`);
  return value;
}

function normalizeIdentity(url) {
  return {
    host: url.hostname.toLowerCase().replace(/^\[|\]$/g, ""),
    port: url.port || "5432",
    database: decodeURIComponent(url.pathname.replace(/^\/+/, "")).toLowerCase(),
  };
}

function parseTargetUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail("NEON_DIRECT_URL no es una URL válida.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    fail("NEON_DIRECT_URL debe empezar por postgres:// o postgresql://.");
  }
  if (url.hash) fail("NEON_DIRECT_URL no debe contener fragmentos.");
  const host = url.hostname.toLowerCase();
  if (host.includes("-pooler.")) fail("NEON_DIRECT_URL debe usar el endpoint directo, no el agrupado (-pooler).");
  if (LOCAL_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal")) {
    fail("NEON_DIRECT_URL no puede apuntar a un destino local.");
  }
  if (!NEON_HOST.test(host)) fail("NEON_DIRECT_URL debe apuntar al endpoint directo de Neon (ep-….neon.tech).");
  if ((url.port || "5432") !== "5432") fail("NEON_DIRECT_URL debe usar el puerto 5432 del endpoint directo.");
  for (const parameter of url.searchParams.keys()) {
    if (!ALLOWED_PARAMETERS.has(parameter)) fail(`NEON_DIRECT_URL contiene el parámetro no admitido "${parameter}".`);
  }
  const repeated = [...new Set(url.searchParams.keys())]
    .filter((parameter) => url.searchParams.getAll(parameter).length > 1);
  if (repeated.length > 0) fail(`NEON_DIRECT_URL repite el parámetro "${repeated[0]}"; deja una sola aparición.`);
  const problems = [];
  if (url.searchParams.get("sslmode") !== "verify-full") {
    problems.push("sslmode debe ser verify-full (validación de certificado y nombre de host)");
  }
  const channelBinding = url.searchParams.get("channel_binding");
  if (channelBinding !== null && !ALLOWED_CHANNEL_BINDING.has(channelBinding)) {
    problems.push(`channel_binding debe ser disable o desaparecer, porque pg 8.16.3 no implementa "${channelBinding}"`);
  }
  const connectTimeout = url.searchParams.get("connect_timeout");
  if (connectTimeout !== null && !/^[1-9][0-9]{0,2}$/.test(connectTimeout)) {
    problems.push("connect_timeout debe ser un entero entre 1 y 300 segundos");
  }
  if (problems.length > 0) fail(`NEON_DIRECT_URL no es segura: ${problems.join("; ")}.`);
  if (!url.password) fail("NEON_DIRECT_URL no contiene contraseña.");
  remember(raw);
  remember(url.password);
  remember(decodeURIComponent(url.password));
  return {
    url,
    raw,
    host,
    port: "5432",
    database: decodeURIComponent(url.pathname.replace(/^\/+/, "")),
    user: decodeURIComponent(url.username),
  };
}

function readExpectations(env) {
  const project = requireVariable(env, "NEON_EXPECTED_PROJECT");
  const branch = requireVariable(env, "NEON_EXPECTED_BRANCH");
  const database = requireVariable(env, "NEON_EXPECTED_DATABASE");
  const user = requireVariable(env, "NEON_EXPECTED_USER");
  const major = Number(requireVariable(env, "NEON_EXPECTED_MAJOR"));
  if (!Number.isInteger(major) || major < 15 || major > 19) fail("NEON_EXPECTED_MAJOR debe ser una versión mayor entre 15 y 19.");
  const authorization = requireVariable(env, "NEON_AUTHORIZATION");
  if (authorization !== `${project}/${branch}/${database}`) {
    fail(`Falta autorización escrita explícita para ${project}/${branch}/${database}. `
      + "NEON_AUTHORIZATION debe contener exactamente <proyecto>/<rama>/<base>.");
  }
  return { project, branch, database, user, major, authorization };
}

function assertNotSharedDestination(target, env) {
  const identity = normalizeIdentity(target.url);
  for (const variable of COMPARED_VARIABLES) {
    const raw = env[variable];
    if (!raw) continue;
    let other;
    try {
      other = new URL(raw);
    } catch {
      fail(`No se pudo verificar ${variable}; retírala del proceso antes de migrar.`);
    }
    const otherIdentity = normalizeIdentity(other);
    if (otherIdentity.host === identity.host && otherIdentity.port === identity.port
      && otherIdentity.database === identity.database) {
      fail(`NEON_DIRECT_URL comparte destino con ${variable}.`);
    }
  }
}

function assertExpectations(target, expected) {
  if (target.database !== expected.database) {
    fail(`La base de NEON_DIRECT_URL no coincide con NEON_EXPECTED_DATABASE (${expected.database}).`);
  }
  if (target.user !== expected.user) {
    fail(`El rol de NEON_DIRECT_URL no coincide con NEON_EXPECTED_USER (${expected.user}).`);
  }
}

const emptyStateSql = `
  select json_build_object(
    'database', current_database(), 'user', current_user, 'login', session_user,
    'version', current_setting('server_version'), 'major', current_setting('server_version_num')::int / 10000,
    'port', inet_server_port(),
    'ssl', (select ssl from pg_stat_ssl where pid = pg_backend_pid()),
    'tls', (select version from pg_stat_ssl where pid = pg_backend_pid()),
    'journalExists', to_regclass('drizzle.__drizzle_migrations') is not null,
    'userTables', (select count(*)::int from pg_tables
      where schemaname not in ('pg_catalog', 'information_schema') and schemaname !~ '^pg_'
        and not (schemaname = 'drizzle' and tablename = '__drizzle_migrations')),
    'drizzleObjects', (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'drizzle'
        and c.relname not in ('__drizzle_migrations', '__drizzle_migrations_id_seq', '__drizzle_migrations_pkey')),
    'otherSchemas', (select count(*)::int from pg_namespace
      where nspname not in ('pg_catalog', 'information_schema', 'public', 'drizzle') and nspname !~ '^pg_')
  ) as value
`;

const neonIdentitySql = `
  select json_build_object('database', current_database(),
    'version', current_setting('server_version'), 'major', current_setting('server_version_num')::int / 10000,
    'readOnly', current_setting('transaction_read_only') = 'on',
    'journalExists', to_regclass('drizzle.__drizzle_migrations') is not null) as value
`;

const neonInspectionSettings = "set local search_path=pg_catalog; set local statement_timeout='20s'; set local lock_timeout='5s'";

// Neon termina TLS en el proxy del endpoint: el backend puede no ver la sesión
// cifrada (`pg_stat_ssl.ssl = false`) aunque el cliente haya completado un
// handshake verify-full. La prueba fiable es el socket del cliente.
function tlsEvidence(client) {
  const stream = client?.connection?.stream ?? client?.stream;
  if (!stream || stream.encrypted !== true) return { tls: false, authorized: false, protocol: null, peer: null };
  const certificate = stream.getPeerCertificate?.() ?? {};
  return {
    tls: true,
    authorized: stream.authorized === true,
    protocol: stream.getProtocol?.() ?? null,
    peer: certificate?.subject?.CN ?? null,
  };
}

async function readEmptyState(client) {
  await client.query("begin isolation level repeatable read read only");
  try {
    await client.query(neonInspectionSettings);
    const { rows } = await client.query(emptyStateSql);
    const identity = rows[0].value;
    if (identity.journalExists) {
      const journal = await client.query("select count(*)::int as total from drizzle.__drizzle_migrations");
      identity.journalRows = journal.rows[0].total;
    } else {
      identity.journalRows = 0;
    }
    return identity;
  } finally {
    await client.query("rollback");
  }
}

async function readNeonState(client, expected) {
  await client.query("begin isolation level repeatable read read only");
  try {
    await client.query(neonInspectionSettings);
    const readValue = async (query) => (await client.query(query)).rows[0].value;
    const identity = await readValue(neonIdentitySql);
    if (!identity.readOnly || identity.major !== expected.major || identity.database !== expected.database) {
      fail(`La identidad Neon en solo lectura no coincide con ${expected.database} (PostgreSQL ${expected.major}).`);
    }
    return {
      identity,
      journal: identity.journalExists ? await readValue(journalSql) : [],
      catalog: await readValue(catalogSql),
    };
  } finally {
    await client.query("rollback");
  }
}

async function main(env = process.env) {
  const expected = readExpectations(env);
  const raw = env.NEON_DIRECT_URL;
  delete env.NEON_DIRECT_URL;
  if (!raw) fail("Falta NEON_DIRECT_URL.");
  const target = parseTargetUrl(raw);
  assertExpectations(target, expected);
  assertNotSharedDestination(target, env);

  const migrations = expectedJournal();
  if (migrations.length !== 17 || migrations.at(-1).tag !== HEAD_TAG) {
    fail(`El repositorio no aporta las 17 migraciones esperadas hasta ${HEAD_TAG}.`);
  }

  console.log(`[neon] Destino autorizado ${expected.project}/${expected.branch}/${expected.database}`
    + ` (host ${target.host}, rol ${target.user}, PostgreSQL ${expected.major}).`);
  const client = new Client({
    connectionString: target.raw,
    connectionTimeoutMillis: 15_000,
    query_timeout: 180_000,
    application_name: "art-workshop-initial-migration",
  });
  await client.connect();
  try {
    const before = await readEmptyState(client);
    const wire = tlsEvidence(client);
    console.log(`[neon] Servidor ${before.version}, puerto ${before.port}, base ${before.database}, `
      + `rol ${before.user}, modo ${before.major}.`);
    console.log(`[neon] TLS del cliente: ${wire.tls
      ? `activo (${wire.protocol ?? "TLS"}), certificado ${wire.authorized ? "verificado" : "NO verificado"}, CN ${wire.peer ?? "desconocido"}`
      : "ausente"}; el backend informa ssl=${before.ssl ?? "null"}, ${before.tls ?? "sin versión"}.`);
    if (!wire.tls) fail("La conexión no usa TLS.");
    if (!wire.authorized) fail("El certificado del servidor no se pudo verificar con sslmode=verify-full.");
    if (before.ssl !== true) {
      console.log("[neon] Nota: el backend no ve la sesión cifrada porque el TLS termina en el proxy de Neon; "
        + "la garantía la aporta el handshake verify-full del cliente.");
    }
    if (before.port !== 5432) fail(`El puerto efectivo es ${before.port}; se esperaba el endpoint directo 5432.`);
    if (before.user !== expected.user || before.login !== expected.user) {
      fail(`El rol efectivo no coincide con ${expected.user}.`);
    }
    if (before.database !== expected.database) fail(`La base efectiva no coincide con ${expected.database}.`);
    if (before.major !== expected.major) {
      fail(`El servidor es PostgreSQL ${before.major}; el repositorio se validó para ${expected.major}.`);
    }
    if (before.otherSchemas !== 0) {
      fail(`La base contiene ${before.otherSchemas} esquemas ajenos; detente y revisa antes de migrar.`);
    }
    if (before.drizzleObjects !== 0) {
      fail(`El esquema drizzle contiene ${before.drizzleObjects} objetos ajenos al journal; `
        + "detente y revisa antes de migrar.");
    }
    const empty = before.userTables === 0 && !before.journalExists;
    const resumable = before.userTables === 0 && before.journalExists && before.journalRows === 0;
    if (!empty && !resumable) {
      fail(`La base no está vacía (tablas=${before.userTables}, `
        + `journal=${before.journalExists ? before.journalRows : "ausente"}); no se migra.`);
    }
    console.log(`[neon] Estado ${empty ? "vacío" : "con journal vacío reanudable"}: `
      + `${migrations.length} migraciones pendientes.`);

    try {
      await migrate(drizzle(client), { migrationsFolder });
    } catch (error) {
      const applied = await readNeonState(client, expected).then((state) => state.journal.length).catch(() => null);
      fail(`El migrador falló: ${redact(error?.message ?? error)}. `
        + (applied === null ? "No se pudo releer el journal."
          : `Entradas de journal aplicadas: ${applied}`
            + (applied === 0 ? "; la transacción del migrador no dejó cambios." : "; revisa el estado antes de reintentar.")));
    }

    const state = await readNeonState(client, expected);
    const report = checkDatabaseState(state, {});
    if (state.journal.length !== migrations.length) {
      fail(`Journal con ${state.journal.length} entradas; se esperaban ${migrations.length}.`);
    }
    if (state.journal.some((row, index) => row.hash !== migrations[index].hash || row.when !== migrations[index].when)) {
      fail("El journal no coincide fila a fila con el repositorio.");
    }
    if (report.errors.length > 0) fail(`Verificación final fallida: ${report.errors.join(" ")}`);
    console.log(`[neon] OK journal ${state.journal.length}/${migrations.length}, última ${report.last}, `
      + `huella ${schemaFingerprint(state.catalog).slice(0, 12)}… (idéntica a la línea base PostgreSQL 15/18).`);
    const counts = {};
    for (const [kind] of state.catalog) counts[kind] = (counts[kind] ?? 0) + 1;
    console.log(`[neon] Catálogo ${counts.relation ?? 0} relaciones, ${counts.column ?? 0} columnas, `
      + `${counts.constraint ?? 0} restricciones, ${counts.index ?? 0} índices, ${counts.enum ?? 0} enums, `
      + `${counts.function ?? 0} funciones, ${counts.sequence ?? 0} secuencias, ${counts.trigger ?? 0} triggers.`);
    console.log("[neon] Base alojada migrada y verificada. DEV y TEST locales no se han tocado.");
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => { process.exitCode ??= 0; },
    (error) => {
      console.error(`[neon] ERROR ${redact(error?.message ?? error)}`);
      process.exitCode = 1;
    },
  );
}
