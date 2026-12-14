import { randomUUID } from "node:crypto";
import { checkServerIdentity } from "node:tls";
import { pathToFileURL } from "node:url";

// Enable only after matching the exact direct hostname against the production
// branch in the Neon console and reviewing the resulting source change.
const productionTarget = { host: "ep-rapid-mud-bhma9m9r.c-10.eu-central-1.aws.neon.tech", database: "neondb", user: "neondb_owner" };

class BootstrapError extends Error {}

function reject(message) {
  throw new BootstrapError(message);
}

export function validBootstrapPassword(password) {
  return typeof password === "string" && password.length >= 12 && password.length <= 128
    && Buffer.byteLength(password, "utf8") <= 72;
}

export function bootstrapEmailSchema(z) {
  return z.string().max(1024)
    .transform((value) => value.trim().replace(/\s+/g, "").toLowerCase())
    .pipe(z.email());
}

export function readTarget(raw, approved) {
  if (!raw) reject("BOOTSTRAP_DATABASE_URL is required.");
  if (!approved.host || !/^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(approved.host)
    || approved.host.split(".")[0].endsWith("-pooler")) {
    reject("No approved direct Production endpoint is configured.");
  }

  let url, user, password, database;
  try {
    url = new URL(raw);
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    reject("Invalid bootstrap connection configuration.");
  }

  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hash
    || (url.port && url.port !== "5432") || !password || password.includes("\0")
    || url.hostname !== approved.host || user !== approved.user || database !== approved.database) {
    reject("Bootstrap connection does not match the approved Production target.");
  }
  const parameters = [...url.searchParams];
  if (parameters.length !== 1 || parameters[0][0] !== "sslmode" || parameters[0][1] !== "verify-full") {
    reject("Bootstrap requires exactly sslmode=verify-full and no other connection parameters.");
  }

  return {
    host: approved.host, port: 5432, database, user, password,
    ssl: { rejectUnauthorized: true, servername: approved.host },
    connectionTimeoutMillis: 5000,
    options: "-c search_path=pg_catalog",
  };
}

export async function runBootstrap({ env, approved, createClient, parseEmail, hashPassword, output }) {
  let client;
  let transaction = false;
  let committing = false;
  try {
    const config = readTarget(env.BOOTSTRAP_DATABASE_URL, approved);
    const email = parseEmail(env.SUPER_ADMIN_EMAIL);
    const password = env.SUPER_ADMIN_PASSWORD;
    if (!email || !validBootstrapPassword(password)) {
      reject("Invalid super admin input.");
    }

    client = createClient(config);
    await client.connect();
    const socket = client.connection.stream;
    if (socket.encrypted !== true || socket.authorized !== true
      || checkServerIdentity(approved.host, socket.getPeerCertificate())) {
      reject("Could not verify the Production TLS peer.");
    }

    const identity = await client.query(
      "select current_database() as database, current_user as role, session_user as login_role",
    );
    const row = identity.rows[0];
    if (row?.database !== approved.database || row?.role !== approved.user || row?.login_role !== approved.user) {
      reject("PostgreSQL identity does not match the approved Production target.");
    }

    await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    transaction = true;
    if ((await client.query("select 1 from public.users where role = 'SUPER_ADMIN' limit 1")).rowCount) {
      reject("A SUPER_ADMIN already exists. Aborting.");
    }
    if ((await client.query("select 1 from public.users where email_normalized = $1 limit 1", [email])).rowCount) {
      reject("A user with that email already exists. Aborting.");
    }

    const hash = await hashPassword(password);
    await client.query(
      `insert into public.users (id, email, email_normalized, password_hash, role, status, created_at, updated_at)
       values ($1, $2, $2, $3, 'SUPER_ADMIN', 'ACTIVE', now(), now())`,
      [randomUUID(), email, hash],
    );
    committing = true;
    await client.query("COMMIT");
    transaction = false;
    output.log("SUPER_ADMIN account created successfully.");
    return 0;
  } catch (error) {
    if (transaction) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection may already be closed. Never replay a write.
      }
    }
    output.error(committing
      ? "COMMIT was not confirmed. Verify the result in read-only mode before any retry."
      : error instanceof BootstrapError ? error.message : "Failed to create SUPER_ADMIN account.");
    return 1;
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        output.error("Could not confirm connection cleanup.");
      }
    }
  }
}

async function main() {
  const [{ Client }, { default: bcrypt }, { z }] = await Promise.all([
    import("pg"), import("bcrypt"), import("zod"),
  ]);
  const emailSchema = bootstrapEmailSchema(z);
  process.exitCode = await runBootstrap({
    env: process.env,
    approved: productionTarget,
    createClient: (config) => new Client(config),
    parseEmail: (value) => emailSchema.safeParse(value).data,
    hashPassword: (value) => bcrypt.hash(value, 12),
    output: console,
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    console.error("Could not initialize the bootstrap.");
    process.exitCode = 1;
  });
}
