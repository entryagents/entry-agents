import { expect, test } from "bun:test";
import { join } from "node:path";

const web = join(import.meta.dirname, "../..");

async function runMigration(env: Record<string, string>) {
  const node = Bun.which("node");
  if (!node) throw new Error("Node executable unavailable");
  // Do not inherit app credentials, NODE_OPTIONS, or any ambient deployment
  // setting. These pre-connect tests must never contact an actual database.
  const proc = Bun.spawn([node, join(web, "lib/db/migrate.ts")], {
    cwd: web,
    env: { PATH: process.env.PATH ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => proc.kill(), 10_000);
  try {
    const [exit, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

const bounded = { ENTRY_BOUNDED_RELEASE_MIGRATION: "1" };

test("ordinary migration skip behavior stays unchanged", async () => {
  expect((await runMigration({})).exit).toBe(0);
  expect((await runMigration({ VERCEL_ENV: "preview" })).exit).toBe(0);
});

test("bounded release never falls back to app connection or successful skip", async () => {
  const missing = await runMigration({
    ...bounded,
    POSTGRES_URL: "postgres://localhost:1/unused_fixture",
  });
  expect(missing.exit).toBe(1);
  expect(missing.stdout).toContain(
    "Direct release migration connection required",
  );
  expect((await runMigration({ ...bounded, VERCEL_ENV: "preview" })).exit).toBe(
    1,
  );
  const invalid = await runMigration({ ENTRY_BOUNDED_RELEASE_MIGRATION: "0" });
  expect(invalid.exit).toBe(1);
  expect(invalid.stderr).toContain("Invalid bounded release migration mode");
});

test("bounded release rejects known pooler and arbitrary startup options before connecting", async () => {
  const candidates = [
    "postgres://fixture-pooler.invalid/unused",
    "postgres://localhost:1/unused?options=-c%20search_path%3Dfixture_wrong",
    "postgres://localhost:1/unused?OPTIONS=-c%20lock_timeout%3D0",
    "postgres://localhost:1/unused?options=",
    "https://localhost:1/unused",
  ];
  for (const url of candidates) {
    const result = await runMigration({
      ...bounded,
      ENTRY_RELEASE_MIGRATION_DIRECT_URL: url,
    });
    expect(result.exit).toBe(1);
    expect(result.stderr).toContain(
      "Invalid bounded release migration connection",
    );
    expect(result.stderr).not.toContain(url);
  }
});
