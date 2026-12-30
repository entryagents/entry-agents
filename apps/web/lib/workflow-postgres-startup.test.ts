import { describe, expect, test } from "bun:test";
import {
  shouldStartPostgresWorkflowWorker,
  startConfiguredWorkflowWorker,
} from "./workflow-postgres-startup";

const fixtureKey = Buffer.alloc(32, 1).toString("base64");
const fixture = {
  NODE_ENV: "test",
  ENTRY_WORKFLOW_BACKEND: "postgres",
  WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
  POSTGRES_URL: "postgres://fixture:app-fake@other-db.example.invalid/app",
  WORKFLOW_POSTGRES_URL: "postgres://fixture:world-fake@127.0.0.1:5432/world",
  WORKFLOW_POSTGRES_DEPLOYMENT_ID: "test-build",
  WORKFLOW_POSTGRES_MAX_POOL_SIZE: "4",
  WORKFLOW_POSTGRES_WORKER_CONCURRENCY: "2",
  WORKFLOW_POSTGRES_JOB_PREFIX: "test_world_",
  WORKFLOW_POSTGRES_ENCRYPTION_KEYS: JSON.stringify([
    { id: "fixture", from: "2020-01-01", key: fixtureKey },
  ]),
  PORT: "3000",
  WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:3000",
} satisfies NodeJS.ProcessEnv;

describe("self-host Workflow configuration", () => {
  test("default Vercel registrations never load a worker", async () => {
    let loads = 0;
    const env = {
      NODE_ENV: "production",
      VERCEL_ENV: "production",
      VERCEL_DEPLOYMENT_ID: "dpl-fixture",
    } as const;
    expect(shouldStartPostgresWorkflowWorker(env)).toBeFalse();
    await startConfiguredWorkflowWorker(env, {}, async () => {
      loads++;
      throw new Error("unexpected load");
    });
    expect(loads).toBe(0);
    expect(shouldStartPostgresWorkflowWorker({ NODE_ENV: "test" })).toBeFalse();
  });

  test("non-Vercel production requires explicit backend", () => {
    for (const flags of [{}, { VERCEL: "1" }, { VERCEL_ENV: "production" }]) {
      expect(() =>
        shouldStartPostgresWorkflowWorker({ NODE_ENV: "production", ...flags }),
      ).toThrow("ENTRY_WORKFLOW_BACKEND");
    }
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        VERCEL_DEPLOYMENT_ID: "dpl-stale",
      }),
    ).toThrow("on Vercel");
  });

  test("explicit configured local worker is allowed", () => {
    expect(shouldStartPostgresWorkflowWorker(fixture)).toBeTrue();
  });

  test("self-host release marker binds Workflow and Next to the same exact build", async () => {
    const sha = "a".repeat(40);
    const other = "b".repeat(40);
    const marked = {
      ...fixture,
      ENTRY_SELF_HOST_RELEASE_SHA: sha,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: `entry-${sha}`,
      NEXT_DEPLOYMENT_ID: `entry-${sha}`,
    };
    expect(shouldStartPostgresWorkflowWorker(marked)).toBeTrue();
    expect(
      shouldStartPostgresWorkflowWorker({
        ...marked,
        NEXT_DEPLOYMENT_ID: undefined,
      }),
    ).toBeTrue();
    for (const env of [
      { ...marked, WORKFLOW_POSTGRES_DEPLOYMENT_ID: `entry-${other}` },
      { ...marked, WORKFLOW_POSTGRES_DEPLOYMENT_ID: sha },
      { ...marked, NEXT_DEPLOYMENT_ID: `entry-${other}` },
      { ...marked, NEXT_DEPLOYMENT_ID: "" },
      { ...marked, ENTRY_SELF_HOST_RELEASE_SHA: undefined },
      { ...marked, ENTRY_SELF_HOST_RELEASE_SHA: "0".repeat(40) },
      { ...marked, ENTRY_SELF_HOST_RELEASE_SHA: "invalid" },
    ]) {
      let loads = 0;
      await expect(
        startConfiguredWorkflowWorker(env, {}, async () => {
          loads++;
          return { start: async () => {} };
        }),
      ).rejects.toThrow("Invalid self-host Workflow config");
      expect(loads).toBe(0);
    }
  });

  test("PG target without opt-in or invalid backend cannot initialize", () => {
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        NODE_ENV: "test",
        WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
      }),
    ).toThrow("ENTRY_WORKFLOW_BACKEND");
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        ENTRY_WORKFLOW_BACKEND: "unknown",
      }),
    ).toThrow("ENTRY_WORKFLOW_BACKEND");
  });

  for (const field of [
    "WORKFLOW_TARGET_WORLD",
    "WORKFLOW_POSTGRES_MAX_POOL_SIZE",
    "WORKFLOW_POSTGRES_WORKER_CONCURRENCY",
    "POSTGRES_URL",
    "WORKFLOW_POSTGRES_URL",
    "WORKFLOW_POSTGRES_DEPLOYMENT_ID",
    "WORKFLOW_POSTGRES_JOB_PREFIX",
    "WORKFLOW_POSTGRES_ENCRYPTION_KEYS",
    "WORKFLOW_LOCAL_BASE_URL",
    "PORT",
  ] as const) {
    test(`missing ${field} fails closed without loading World`, async () => {
      let loads = 0;
      await expect(
        startConfiguredWorkflowWorker(
          { ...fixture, [field]: undefined },
          {},
          async () => {
            loads++;
            return { start: async () => {} };
          },
        ),
      ).rejects.toThrow(field === "PORT" ? "WORKFLOW_LOCAL_BASE_URL" : field);
      expect(loads).toBe(0);
    });
  }

  test("cannot reuse application DB endpoint even with different database/owner", () => {
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        POSTGRES_URL: "postgresql://another:fake@127.0.0.1/app",
      }),
    ).toThrow("separate instances");
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        WORKFLOW_POSTGRES_URL:
          "postgres://fixture:world-fake@remote-db.example.invalid/world",
      }),
    ).toThrow("loopback");
  });

  test("rejects connection-string overrides and ambiguous endpoints", () => {
    for (const key of [
      "host",
      "%68ost",
      "port",
      "database",
      "user",
      "password",
      "options",
      "sslrootcert",
      "sslmode",
    ]) {
      expect(() =>
        shouldStartPostgresWorkflowWorker({
          ...fixture,
          WORKFLOW_POSTGRES_URL: `${fixture.WORKFLOW_POSTGRES_URL}?${key}=override`,
        }),
      ).toThrow("unsupported connection parameters");
    }
    for (const key of ["host", "port", "database", "user", "options"]) {
      expect(() =>
        shouldStartPostgresWorkflowWorker({
          ...fixture,
          POSTGRES_URL: `${fixture.POSTGRES_URL}?${key}=override`,
        }),
      ).toThrow("unsupported connection parameters");
    }
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        WORKFLOW_POSTGRES_URL: "postgres://fixture:fake@127.0.0.1/world",
      }),
    ).toThrow("loopback");
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        POSTGRES_URL: "postgres://fixture:fake@127.0.0.1/app",
        PGPORT: "05432",
      }),
    ).toThrow("separate instances");
    expect(
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        POSTGRES_URL: `${fixture.POSTGRES_URL}?sslmode=require&channel_binding=require`,
      }),
    ).toBeTrue();
  });

  test("cannot turn off worker execution or start postgres mode on Vercel", () => {
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        WORKFLOW_POSTGRES_SKIP_WORKERS: "1",
      }),
    ).toThrow("SKIP_WORKERS");
    expect(() =>
      shouldStartPostgresWorkflowWorker({ ...fixture, VERCEL: "1" }),
    ).toThrow("on Vercel");
  });

  test("rejects external and nonmatching loopback dispatch", () => {
    for (const url of [
      "https://entry-agents.dev",
      "http://127.0.0.1:3001",
      "http://127.0.0.1:3000/other",
      "http://127.0.0.1:3000@evil.example.invalid",
      "http://localhost:3000",
    ]) {
      expect(() =>
        shouldStartPostgresWorkflowWorker({
          ...fixture,
          WORKFLOW_LOCAL_BASE_URL: url,
        }),
      ).toThrow("loopback server PORT");
    }
  });

  test("malformed, missing-current, or null encryption keys fail safely", () => {
    for (const from of ["2999-01-01", "2026-01-01T00:00:00", "bad"]) {
      expect(() =>
        shouldStartPostgresWorkflowWorker({
          ...fixture,
          WORKFLOW_POSTGRES_ENCRYPTION_KEYS: JSON.stringify([
            { id: "fixture", from, key: fixtureKey },
          ]),
        }),
      ).toThrow("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
    }
    for (const key of [null, "not-a-key"]) {
      expect(() =>
        shouldStartPostgresWorkflowWorker({
          ...fixture,
          WORKFLOW_POSTGRES_ENCRYPTION_KEYS: JSON.stringify([
            { id: "fixture", from: "2020-01-01", key },
          ]),
        }),
      ).toThrow("WORKFLOW_POSTGRES_ENCRYPTION_KEYS");
    }
    expect(() =>
      shouldStartPostgresWorkflowWorker({
        ...fixture,
        WORKFLOW_POSTGRES_URL: "https://password-should-never-appear",
      }),
    ).toThrow("Invalid self-host Workflow config: WORKFLOW_POSTGRES_URL");
  });
});

describe("self-host worker startup", () => {
  test("three concurrent registrations start one worker", async () => {
    let loads = 0;
    let starts = 0;
    const globals = {};
    const load = async () => {
      loads++;
      await Promise.resolve();
      return {
        start: async () => {
          starts++;
          await Promise.resolve();
        },
      };
    };
    await Promise.all([
      startConfiguredWorkflowWorker(fixture, globals, load),
      startConfiguredWorkflowWorker(fixture, globals, load),
      startConfiguredWorkflowWorker(fixture, globals, load),
    ]);
    expect(loads).toBe(1);
    expect(starts).toBe(1);
  });

  test("startup failure is not swallowed or retried in same process", async () => {
    let attempts = 0;
    const globals = {};
    const load = async () => ({
      start: async () => {
        attempts++;
        throw new Error("fixture start failed");
      },
    });
    await expect(
      startConfiguredWorkflowWorker(fixture, globals, load),
    ).rejects.toThrow("fixture start failed");
    await expect(
      startConfiguredWorkflowWorker(fixture, globals, load),
    ).rejects.toThrow("fixture start failed");
    expect(attempts).toBe(1);
  });

  test("missing world worker rejects startup", async () => {
    await expect(
      startConfiguredWorkflowWorker(fixture, {}, async () => ({})),
    ).rejects.toThrow("World does not expose a worker");
  });
});
