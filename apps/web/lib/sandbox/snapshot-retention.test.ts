import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

mock.module("server-only", () => ({}));

const NOW = Date.parse("2026-12-27T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const age = (days: number) => new Date(NOW - days * DAY);

type FixtureRow = {
  id: string;
  snapshotUrl: string | null;
  snapshotCreatedAt: Date | null;
  status: "running" | "archived";
  userId: string;
};

type InventorySnapshot = {
  id: string;
  name: string;
  createdAt: string;
  status: string;
};

let rows: FixtureRow[] = [];
let inventory: InventorySnapshot[] = [];
let providerDeletionFails = false;
let r2Configured = false;
const statements: Array<{ sql: string; params: unknown[] }> = [];
const dialect = new PgDialect();
function observe(condition: SQL) {
  const query = dialect.sqlToQuery(condition);
  statements.push(query);
  return query;
}

// Execute only the predicates used by the previous retention module against
// synthetic in-memory rows. The real Drizzle conditions are captured, rather
// than hardcoding a fake "successful cleanup" response.
function selectWhere(condition: SQL) {
  const { sql, params } = observe(condition);
  const chosen = rows.filter((row) => {
    if (
      !row.snapshotUrl ||
      (row.snapshotUrl.startsWith("r2:") &&
        row.snapshotUrl.includes("/verified/"))
    )
      return false;
    if (sql.includes('"snapshot_created_at" <')) {
      const cutoff = params.find(
        (param) => typeof param === "string" && param.includes("T"),
      );
      if (!cutoff || typeof cutoff !== "string")
        throw new Error("Unexpected cutoff SQL");
      return (
        row.snapshotCreatedAt !== null &&
        row.snapshotCreatedAt.getTime() < Date.parse(cutoff)
      );
    }
    if (sql.includes('"user_id" =')) {
      return row.userId === params[0] && row.status !== "archived";
    }
    throw new Error("Unexpected fixture select SQL");
  });
  return Object.assign(Promise.resolve(chosen), {
    orderBy: () =>
      Promise.resolve(
        [...chosen].sort(
          (a, b) =>
            (b.snapshotCreatedAt?.getTime() ?? 0) -
            (a.snapshotCreatedAt?.getTime() ?? 0),
        ),
      ),
  });
}

const db = {
  select: mock(() => ({ from: () => ({ where: selectWhere }) })),
  update: mock(() => ({
    set: (patch: Pick<FixtureRow, "snapshotUrl" | "snapshotCreatedAt">) => ({
      where: async (condition: SQL) => {
        const { sql, params } = observe(condition);
        for (const row of rows) {
          if (sql.includes('"snapshot_created_at" <')) {
            const cutoff = params.find(
              (param) => typeof param === "string" && param.includes("T"),
            );
            if (typeof cutoff !== "string")
              throw new Error("Unexpected cutoff SQL");
            if (
              row.snapshotUrl &&
              !(
                row.snapshotUrl.startsWith("r2:") &&
                row.snapshotUrl.includes("/verified/")
              ) &&
              row.snapshotCreatedAt &&
              row.snapshotCreatedAt.getTime() < Date.parse(cutoff)
            )
              Object.assign(row, patch);
          } else if (sql.includes('"id" =')) {
            if (row.id === params[0]) Object.assign(row, patch);
          } else {
            throw new Error("Unexpected fixture update SQL");
          }
        }
      },
    }),
  })),
};
mock.module("@/lib/db/client", () => ({ db }));

const realSandbox = await import("@entry-agents/sandbox");
const deleteBoxdSnapshot = mock(async (_name: string) => {
  if (providerDeletionFails)
    throw new Error("Ambiguous provider delete failure");
});
const listAllBoxdSnapshots = mock(async () => inventory);
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  deleteBoxdSnapshot,
  listAllBoxdSnapshots,
}));

const getR2Config = mock(() => (r2Configured ? { fixture: true } : null));
const r2DeleteObject = mock(async (_config: unknown, _key: string) => {
  if (providerDeletionFails) throw new Error("Ambiguous object delete failure");
});
mock.module("./r2-workspace", () => ({ getR2Config, r2DeleteObject }));
mock.module("./r2-sandbox-io", () => ({
  isR2SnapshotUrl: (value: string) => value.startsWith("r2:"),
  extractR2KeyFromSnapshotUrl: (value: string) => value.slice(3),
}));

const sweepSupersededAutosaves = mock(async () => ({
  candidates: 0,
  deleted: 0,
  candidateBytes: 0,
}));
mock.module("./autosave-gc", () => ({ sweepSupersededAutosaves }));

const {
  enforceUserSnapshotCap,
  reapExpiredBoxdSnapshots,
  getMaxSavedSnapshotsForUser,
} = await import("./snapshot-retention");

function row(
  id: string,
  snapshotUrl: string,
  days: number,
  status: FixtureRow["status"] = "running",
  userId = "fixture-user",
): FixtureRow {
  return { id, snapshotUrl, snapshotCreatedAt: age(days), status, userId };
}
function native(name: string, days: number): InventorySnapshot {
  return {
    name,
    id: "fixture-id-" + name,
    createdAt: age(days).toISOString(),
    status: "created",
  };
}
function fixtureState() {
  return structuredClone(rows);
}
function expectNoLegacyIOMutations() {
  expect(db.select).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
  expect(deleteBoxdSnapshot).not.toHaveBeenCalled();
  expect(listAllBoxdSnapshots).not.toHaveBeenCalled();
  expect(getR2Config).not.toHaveBeenCalled();
  expect(r2DeleteObject).not.toHaveBeenCalled();
  expect(statements).toEqual([]);
}
const noExpiry = {
  deletedDbSnapshots: 0,
  deletedOrphanedSnapshots: 0,
  deletedNames: [],
  legacyCleanupDisabled: true as const,
};

describe("legacy workspace retention fails closed without shared deletion ownership", () => {
  beforeEach(() => {
    rows = [];
    inventory = [];
    statements.length = 0;
    providerDeletionFails = false;
    r2Configured = false;
    for (const spy of [
      db.select,
      db.update,
      deleteBoxdSnapshot,
      listAllBoxdSnapshots,
      getR2Config,
      r2DeleteObject,
      sweepSupersededAutosaves,
    ])
      spy.mockClear();
  });

  test("ambiguous native DELETE and missing R2 configuration retain the original reference and report zero actual deletions", async () => {
    rows = [
      row("native-expired", "native-expired", 20),
      row("legacy-r2-expired", "r2:workspaces/legacy/archive.tar.gz", 20),
      row("verified-old", "r2:workspaces/verified/archive.tar.gz", 20),
    ];
    inventory = [native("native-expired", 20)];
    providerDeletionFails = true;
    r2Configured = false;
    const before = fixtureState();
    const result = await reapExpiredBoxdSnapshots(NOW);
    expect(result).toEqual(noExpiry);
    expect(rows).toEqual(before);
    expectNoLegacyIOMutations();
    expect(sweepSupersededAutosaves).toHaveBeenCalledTimes(1);
  });

  test("configured R2 with failed deletion still cannot retire a workspace pointer", async () => {
    rows = [
      row("legacy-configured-r2", "r2:workspaces/legacy/configured.tar.gz", 30),
    ];
    r2Configured = true;
    providerDeletionFails = true;
    const before = fixtureState();
    expect(await reapExpiredBoxdSnapshots(NOW)).toEqual(noExpiry);
    expect(rows).toEqual(before);
    expectNoLegacyIOMutations();
    expect(sweepSupersededAutosaves).toHaveBeenCalledTimes(1);
  });

  test("separate autosave canary invocation and failure do not re-enable legacy deletion", async () => {
    rows = [row("old", "legacy-old", 40)];
    const before = fixtureState();
    sweepSupersededAutosaves.mockRejectedValueOnce(
      new Error("synthetic autosave failure"),
    );
    expect(await reapExpiredBoxdSnapshots(NOW)).toEqual(noExpiry);
    expect(rows).toEqual(before);
    expectNoLegacyIOMutations();
    expect(sweepSupersededAutosaves).toHaveBeenCalledTimes(1);
  });

  test("old Boxd inventory cannot be deemed orphaned by age (fresh shared reference, active reference, unknown owner, and apparently unreferenced)", async () => {
    rows = [
      row("old-reference", "shared-snapshot", 20, "archived"),
      row("new-reference", "shared-snapshot", 1, "running", "another-user"),
      row("fresh-active", "active-snapshot", 1),
    ];
    inventory = [
      native("shared-snapshot", 20),
      native("active-snapshot", 20),
      native("untracked-name", 40),
    ];
    const before = fixtureState();
    expect(await reapExpiredBoxdSnapshots(NOW)).toEqual(noExpiry);
    expect(rows).toEqual(before);
    expectNoLegacyIOMutations();
    expect(sweepSupersededAutosaves).toHaveBeenCalledTimes(1);
  });

  test("overflow cap does not evict referenced native or unverified R2 data; policy metadata remains intact", async () => {
    const cap = getMaxSavedSnapshotsForUser(false, "free");
    expect(cap).toBeGreaterThan(0);
    rows = [
      ...Array.from({ length: cap + 2 }, (_, i) =>
        row("ref-" + i, i % 2 ? "r2:legacy-" + i : "legacy-" + i, i + 15),
      ),
      row("archived-shared", "legacy-" + cap, 1, "archived", "other-user"),
    ];
    providerDeletionFails = true;
    const before = fixtureState();
    expect(await enforceUserSnapshotCap("fixture-user", false, "free")).toEqual(
      { evictedCount: 0, evictedSnapshots: [], legacyCleanupDisabled: true },
    );
    expect(rows).toEqual(before);
    expectNoLegacyIOMutations();
    expect(sweepSupersededAutosaves).not.toHaveBeenCalled();
  });
});
