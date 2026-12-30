const POSTGRES_WORLD = "@workflow/world-postgres";
const STARTUP_KEY = Symbol.for("entry-agents.workflow.postgresWorkerStartup");

type WorldStarter = {
  start?: () => Promise<unknown> | unknown;
};

function invalid(setting: string): never {
  // Configuration errors must not include URLs, passwords or key contents.
  throw new Error(`Invalid self-host Workflow config: ${setting}`);
}

function requirePostgresUrl(value: string | undefined, setting: string): URL {
  if (!value || /[\s\\]|%(?![0-9a-f]{2})/i.test(value)) invalid(setting);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalid(setting);
  }
  if (
    (url.protocol !== "postgres:" && url.protocol !== "postgresql:") ||
    !/^[a-z0-9.-]+$/i.test(url.hostname) ||
    url.hash ||
    (url.port && Number(url.port) < 1) ||
    !url.username ||
    url.pathname.length <= 1
  ) {
    invalid(setting);
  }
  return url;
}

function databaseEndpoint(url: URL, defaultPort = "5432"): string {
  const port = url.port || defaultPort;
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    invalid("database port");
  }
  return `${url.hostname.toLowerCase().replace(/\.$/, "")}:${Number(port)}`;
}

function validateEncryptionKeys(value: string | undefined): void {
  if (!value?.trim()) invalid("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
  let entries: unknown;
  try {
    entries = JSON.parse(value);
  } catch {
    invalid("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    invalid("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
  }
  // New self-host runs must always encrypt. Disallow null keys and a
  // future-only list; reject malformed IDs/dates without exposing key values.
  const ids = new Set<string>();
  const dates = new Set<number>();
  let effective = false;
  for (const entry of entries as unknown[]) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("key" in entry) ||
      typeof entry.key !== "string" ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.key) ||
      Buffer.from(entry.key, "base64").length !== 32 ||
      !("id" in entry) ||
      typeof entry.id !== "string" ||
      !entry.id ||
      ids.has(entry.id) ||
      !("from" in entry) ||
      !(
        typeof entry.from === "number" ||
        (typeof entry.from === "string" &&
          /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/i.test(
            entry.from,
          ))
      )
    ) {
      invalid("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
    }
    const from =
      typeof entry.from === "number" ? entry.from : Date.parse(entry.from);
    if (!Number.isFinite(from) || dates.has(from)) {
      invalid("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
    }
    ids.add(entry.id);
    dates.add(from);
    if (from <= Date.now()) effective = true;
  }
  if (!effective) invalid("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
}

/**
 * The ordinary Vercel path is untouched. Explicit self-host mode cannot fall
 * back to the application's database or accidentally target an arbitrary host.
 * Endpoint comparison catches obvious reuse; operator verification is still
 * required for aliases/proxies that resolve to the same database instance.
 */
export function shouldStartPostgresWorkflowWorker(
  env: NodeJS.ProcessEnv,
): boolean {
  if (env.ENTRY_WORKFLOW_BACKEND === undefined) {
    if (env.WORKFLOW_TARGET_WORLD === POSTGRES_WORLD) {
      invalid("ENTRY_WORKFLOW_BACKEND must explicitly be postgres");
    }
    if (env.NODE_ENV === "production" && !env.VERCEL_DEPLOYMENT_ID) {
      invalid("ENTRY_WORKFLOW_BACKEND must explicitly be postgres");
    }
    return false;
  }
  if (env.ENTRY_WORKFLOW_BACKEND !== "postgres") {
    invalid("ENTRY_WORKFLOW_BACKEND");
  }
  if (env.VERCEL === "1" || env.VERCEL_ENV || env.VERCEL_DEPLOYMENT_ID) {
    invalid("Postgres mode on Vercel");
  }
  if (env.WORKFLOW_TARGET_WORLD !== POSTGRES_WORLD) {
    invalid("WORKFLOW_TARGET_WORLD");
  }
  if (env.WORKFLOW_POSTGRES_SKIP_WORKERS === "1") {
    invalid("WORKFLOW_POSTGRES_SKIP_WORKERS");
  }
  const appDb = requirePostgresUrl(env.POSTGRES_URL, "POSTGRES_URL");
  const worldDb = requirePostgresUrl(
    env.WORKFLOW_POSTGRES_URL,
    "WORKFLOW_POSTGRES_URL",
  );
  // pg-connection-string interprets query parameters as potentially
  // overriding authority fields. No alternate connection modifiers are
  // permitted for the dedicated local instance, and the app URL needs only
  // the normal Neon TLS/channel-binding settings.
  for (const key of appDb.searchParams.keys()) {
    if (key !== "sslmode" && key !== "channel_binding") {
      invalid("POSTGRES_URL contains unsupported connection parameters");
    }
  }
  if (worldDb.search || env.WORKFLOW_POSTGRES_URL?.includes("?")) {
    invalid("WORKFLOW_POSTGRES_URL contains unsupported connection parameters");
  }
  if (!worldDb.password || worldDb.hostname !== "127.0.0.1" || !worldDb.port) {
    invalid("WORKFLOW_POSTGRES_URL must use the dedicated loopback database");
  }
  if (
    databaseEndpoint(appDb, env.PGPORT || "5432") === databaseEndpoint(worldDb)
  ) {
    invalid("Workflow and application databases must use separate instances");
  }
  if (!env.WORKFLOW_POSTGRES_DEPLOYMENT_ID?.trim()) {
    invalid("WORKFLOW_POSTGRES_DEPLOYMENT_ID");
  }
  // A release managed by the self-host release controller must consume only
  // its own deployment's queue. Refuse stale wrapper environment before the
  // World loads. Unmarked private installs keep their documented custom IDs.
  const releaseSha = env.ENTRY_SELF_HOST_RELEASE_SHA;
  if (releaseSha !== undefined || env.NEXT_DEPLOYMENT_ID) {
    if (
      !releaseSha ||
      !/^[0-9a-f]{40}$/.test(releaseSha) ||
      releaseSha === "0".repeat(40)
    ) {
      invalid("ENTRY_SELF_HOST_RELEASE_SHA");
    }
    const deploymentId = `entry-${releaseSha}`;
    if (env.WORKFLOW_POSTGRES_DEPLOYMENT_ID !== deploymentId) {
      invalid(
        "WORKFLOW_POSTGRES_DEPLOYMENT_ID does not match release identity",
      );
    }
    if (
      env.NEXT_DEPLOYMENT_ID !== undefined &&
      env.NEXT_DEPLOYMENT_ID !== deploymentId
    ) {
      invalid("NEXT_DEPLOYMENT_ID does not match release identity");
    }
  }
  if (!env.WORKFLOW_POSTGRES_JOB_PREFIX?.trim()) {
    invalid("WORKFLOW_POSTGRES_JOB_PREFIX");
  }
  for (const [setting, max] of [
    ["WORKFLOW_POSTGRES_WORKER_CONCURRENCY", 4],
    ["WORKFLOW_POSTGRES_MAX_POOL_SIZE", 10],
  ] as const) {
    const value = env[setting];
    if (
      !value ||
      !/^\d+$/.test(value) ||
      Number(value) < 1 ||
      Number(value) > max
    ) {
      invalid(setting);
    }
  }
  validateEncryptionKeys(env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS);
  if (
    !env.PORT ||
    !/^\d+$/.test(env.PORT) ||
    Number(env.PORT) < 1 ||
    Number(env.PORT) > 65_535 ||
    env.WORKFLOW_LOCAL_BASE_URL !== `http://127.0.0.1:${env.PORT}`
  ) {
    invalid("WORKFLOW_LOCAL_BASE_URL must match the loopback server PORT");
  }
  return true;
}

/** A failed start remains failed for this process: the supervisor must restart. */
export async function startConfiguredWorkflowWorker(
  env: NodeJS.ProcessEnv,
  globals: Record<PropertyKey, unknown>,
  loadWorld: () => Promise<WorldStarter>,
): Promise<void> {
  if (!shouldStartPostgresWorkflowWorker(env)) return;
  if (!globals[STARTUP_KEY]) {
    globals[STARTUP_KEY] = Promise.resolve().then(async () => {
      const world = await loadWorld();
      if (typeof world.start !== "function") {
        invalid("Workflow World does not expose a worker");
      }
      await world.start();
    });
  }
  await (globals[STARTUP_KEY] as Promise<void>);
}
