import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";
import { shouldApplyBuildMigrations } from "./migration-environment-policy.ts";
import { shouldIgnoreLegacyMigrationError } from "./legacy-migration-reconciliation-policy.ts";

const MIGRATIONS_FOLDER = "./lib/db/migrations";
const MIGRATIONS_SCHEMA = "drizzle";
const MIGRATIONS_TABLE = "__drizzle_migrations";

// Opt-in only for a reviewed release coordinator using an independently
// verified dedicated direct PostgreSQL maintenance connection. The lock bound
// limits each DDL lock wait; the statement bound limits each SQL statement.
// The release coordinator must still bound the whole process and reconcile a
// potentially ambiguous commit against the protected exact migration journal.
const boundedRelease = process.env.ENTRY_BOUNDED_RELEASE_MIGRATION === "1";
const BOUNDED_SETTINGS = {
  lock_timeout: 5000,
  statement_timeout: 30000,
  idle_in_transaction_session_timeout: 30000,
} as const;
// Existing migration SQL uses unqualified CREATE/ALTER and explicitly
// references public relations. Pin the schema for this dedicated session.
const BOUNDED_SEARCH_PATH = "public";
if (
  process.env.ENTRY_BOUNDED_RELEASE_MIGRATION !== undefined &&
  !boundedRelease
) {
  console.error("Invalid bounded release migration mode");
  process.exit(1);
}

type MigrationFile = {
  sql: string[];
  bps: boolean;
  folderMillis: number;
  hash: string;
};

type ErrorWithCause = {
  code?: string;
  message?: string;
  cause?: unknown;
};

if (
  !shouldApplyBuildMigrations({
    VERCEL_ENV: process.env.VERCEL_ENV,
    ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS:
      process.env.ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS,
  })
) {
  console.log(
    "Skipping database migrations for a preview build; enable only on a verified isolated preview database.",
  );
  process.exit(boundedRelease ? 1 : 0);
}

// An application pooler DSN is not a release migration connection. Require
// the coordinator to provide a separately verified direct session URI; never
// fall back to POSTGRES_URL in this opt-in mode.
const url = boundedRelease
  ? process.env.ENTRY_RELEASE_MIGRATION_DIRECT_URL
  : process.env.POSTGRES_URL;
if (!url) {
  console.log(
    boundedRelease
      ? "Direct release migration connection required"
      : "POSTGRES_URL not set — skipping migrations",
  );
  process.exit(boundedRelease ? 1 : 0);
}

function migrationConnectionUrl(raw: string): string {
  if (!boundedRelease) return raw;
  try {
    const parsed = new URL(raw);
    // Defense in depth for the known Neon pooler hostname shape. This check
    // alone cannot prove a generic endpoint is direct; the protected release
    // coordinator still owns that independently verified identity.
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      parsed.hostname.toLowerCase().split(".")[0]?.endsWith("-pooler")
    ) {
      throw new Error("Invalid protocol");
    }
    // postgres-js URL query parameters override connection options; set exact
    // values on the dedicated cloned URI so an old zero timeout cannot win.
    // A pooler that refuses these startup GUCs must fail closed; this is not
    // evidence that a transaction-mode pool supports migration session state.
    const controlled = new Set([
      ...Object.keys(BOUNDED_SETTINGS),
      "search_path",
    ]);
    // Snapshot keys before deleting aliases; the live iterator skips entries
    // when URLSearchParams is mutated during traversal.
    const startupNames = [...parsed.searchParams.keys()];
    for (const name of startupNames) {
      const canonical = name.toLowerCase();
      // Generic options can carry -c settings that override these controls.
      // Do not interpret or silently preserve arbitrary startup options on a
      // release migration connection. Use a reviewed direct endpoint instead.
      if (canonical === "options") throw new Error("Invalid startup options");
      if (controlled.has(canonical)) parsed.searchParams.delete(name);
    }
    for (const [name, value] of Object.entries(BOUNDED_SETTINGS)) {
      parsed.searchParams.set(name, String(value));
    }
    parsed.searchParams.set("search_path", BOUNDED_SEARCH_PATH);
    return parsed.toString();
  } catch {
    console.error("Invalid bounded release migration connection");
    process.exit(1);
  }
}

const client = postgres(migrationConnectionUrl(url), {
  max: 1,
  ...(boundedRelease ? { connect_timeout: 10 } : {}),
});
const db = drizzle(client);

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  const current = error as ErrorWithCause;
  if (typeof current.code === "string") {
    return current.code;
  }

  return getErrorCode(current.cause);
}

function getErrorMessage(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return String(error);
  }

  const current = error as ErrorWithCause;
  if (typeof current.message === "string") {
    return current.message;
  }

  if (current.cause) {
    return getErrorMessage(current.cause);
  }

  return "Unknown database error";
}

async function verifyBoundedSettings(): Promise<void> {
  const settings = await client<
    { name: string; setting: string; unit: string }[]
  >`
    SELECT name, setting, unit
    FROM pg_catalog.pg_settings
    WHERE name IN ('lock_timeout', 'statement_timeout', 'idle_in_transaction_session_timeout')
  `;
  const byName = new Map(
    settings.map((setting) => [setting.name, setting] as const),
  );
  for (const [name, value] of Object.entries(BOUNDED_SETTINGS)) {
    const observed = byName.get(name);
    if (observed?.unit !== "ms" || observed.setting !== String(value)) {
      throw new Error("Bounded release migration settings are not verified");
    }
  }
  const [context] = await client<{ verified: boolean }[]>`
    SELECT pg_catalog.current_setting('search_path') = ${BOUNDED_SEARCH_PATH}
      AND pg_catalog.current_schema() = ${BOUNDED_SEARCH_PATH}
      AND pg_catalog.current_schemas(false) = ARRAY['public']::pg_catalog.name[]
      AND pg_catalog.current_schemas(true) = ARRAY['pg_catalog', 'public']::pg_catalog.name[]
      AS verified
  `;
  if (context?.verified !== true) {
    throw new Error("Bounded release migration schema context is not verified");
  }
}

async function ensureMigrationsTable(): Promise<void> {
  await client.unsafe(`CREATE SCHEMA IF NOT EXISTS "${MIGRATIONS_SCHEMA}"`);
  await client.unsafe(`
    CREATE TABLE IF NOT EXISTS "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )
  `);
}

async function hasRecordedMigrations(): Promise<boolean> {
  const rows = await client.unsafe(`
    SELECT 1
    FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"
    LIMIT 1
  `);

  return rows.length > 0;
}

async function hasLegacySchemaWithoutHistory(): Promise<boolean> {
  const rows = (await client.unsafe(`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'accounts'
    ) AS has_accounts
  `)) as Array<{ has_accounts?: boolean }>;

  return rows[0]?.has_accounts === true;
}

async function reconcileLegacySchema(): Promise<void> {
  console.log(
    "Detected existing schema without migration history. Reconciling migration records…",
  );

  const migrations = readMigrationFiles({
    migrationsFolder: MIGRATIONS_FOLDER,
  }) as MigrationFile[];

  for (const migration of migrations) {
    for (const statement of migration.sql) {
      const sql = statement.trim();
      if (!sql) {
        continue;
      }

      try {
        await client.unsafe(sql);
      } catch (error) {
        if (
          shouldIgnoreLegacyMigrationError(getErrorCode(error), migration.sql)
        ) {
          console.log(
            `Skipping already-applied statement (${getErrorCode(error)}): ${getErrorMessage(error)}`,
          );
          continue;
        }

        throw error;
      }
    }

    await client.unsafe(
      `
        INSERT INTO "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ("hash", "created_at")
        SELECT $1, $2
        WHERE NOT EXISTS (
          SELECT 1 FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" WHERE created_at = $2
        )
      `,
      [migration.hash, migration.folderMillis],
    );
  }

  console.log("Legacy migration reconciliation complete");
}

try {
  if (boundedRelease) {
    await verifyBoundedSettings();
    // The release coordinator has independently proved the exact pre-migration
    // journal. Never create or reconcile missing legacy history on this path.
    if (!(await hasRecordedMigrations())) {
      throw new Error(
        "Recorded migration history required for bounded release",
      );
    }
  } else {
    await ensureMigrationsTable();
    const migrationsRecorded = await hasRecordedMigrations();
    if (!migrationsRecorded && (await hasLegacySchemaWithoutHistory())) {
      await reconcileLegacySchema();
    }
  }

  console.log("Running database migrations…");
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  console.log("Migrations applied successfully");
} catch (error) {
  if (boundedRelease) {
    // Do not log a connection URL or full provider error in release logs.
    console.error(
      "Bounded release migration failed:",
      getErrorCode(error) ?? "verification_failed",
    );
    process.exitCode = 1;
  } else {
    console.error("Migration failed:", error);
    process.exit(1);
  }
} finally {
  await client.end(boundedRelease ? { timeout: 5 } : undefined);
}
