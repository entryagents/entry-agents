import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decodeVerifiedDeleteReceipt,
  encodeVerifiedDeleteReceipt,
} from "../../../../packages/sandbox/boxd/delete-receipt";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const now = Date.now();
function receipt(machine: string) {
  return encodeVerifiedDeleteReceipt(
    {
      endpoint: sha("endpoint"),
      account: sha("account"),
      zone: sha("zone"),
      org: sha("org"),
      owner: sha("owner"),
      machine: sha(machine),
      name: sha(machine),
    },
    { snapshotUrl: "r2:fixture", bytes: 42 },
    now - 26 * 60_000,
  );
}
const sessions = new Proxy(
  { id: "id", userId: "userId", sandboxState: "sandboxState" },
  { get: (_, key) => String(key) },
);
let queried = 0;
let bound = 0;
let grouped = false;
let fail = true;
const selected = [
  {
    sessionId: "bad",
    userId: "a",
    machineId: "bad",
    lifecycleVersion: 0,
    marker: "legacy",
  },
  {
    sessionId: "one",
    userId: "a",
    machineId: "one-vm",
    lifecycleVersion: 1,
    marker: receipt("one-vm"),
  },
  // One physical VM has more aliases than the entire candidate window.
  ...Array.from({ length: 12 }, (_, index) => ({
    sessionId: `z-alias-${index}`,
    userId: "a",
    machineId: "one-vm",
    lifecycleVersion: 1,
    marker: receipt("one-vm"),
  })),
  {
    sessionId: "two",
    userId: "b",
    machineId: "two-vm",
    lifecycleVersion: 2,
    marker: receipt("two-vm"),
  },
  {
    sessionId: "three",
    userId: "c",
    machineId: "three-vm",
    lifecycleVersion: 3,
    marker: receipt("three-vm"),
  },
];
const start = mock(async (_workflow: unknown, _args: unknown[]) => {
  if (fail) throw new Error("unavailable");
  return { runId: "fixture" };
});
mock.module("server-only", () => ({}));
mock.module("drizzle-orm", () => ({
  and: (...x: unknown[]) => x,
  eq: (...x: unknown[]) => x,
  sql: (s: TemplateStringsArray, ...x: unknown[]) =>
    Object.assign([s, x], { as: (name: string) => name }),
}));
mock.module("@entry-agents/sandbox", () => ({ decodeVerifiedDeleteReceipt }));
mock.module("@/app/workflows/archive-sandbox-stop", () => ({
  archiveSandboxStopWorkflow: () => {
    throw new Error("no inline workflow");
  },
}));
mock.module("@/lib/db/schema", () => ({ sessions }));
mock.module("@/lib/db/client", () => ({
  db: {
    selectDistinctOn: (keys: unknown[], fields: Record<string, unknown>) => {
      expect(keys[0]).toBe(sessions.userId);
      expect(keys).toHaveLength(2);
      const expression = keys[1] as [TemplateStringsArray, unknown[]];
      expect(expression[0].join("")).toBe("->>'machineId'");
      expect(expression[1]).toEqual([sessions.sandboxState]);
      return {
        from: () => ({
          where: () => ({
            orderBy: (...keys: unknown[]) => {
              expect(keys[0]).toBe(sessions.userId);
              expect(keys[2]).toBe(sessions.id);
              return {
                as: () => {
                  grouped = true;
                  return fields;
                },
              };
            },
          }),
        }),
      };
    },
    select: (columns: Record<string, unknown>) => {
      queried++;
      expect(Object.keys(columns).sort()).toEqual([
        "lifecycleVersion",
        "machineId",
        "marker",
        "sessionId",
        "userId",
      ]);
      const orderBy = () => ({
        limit: async (n: number) => {
          bound = n;
          // The old query limits before deduplication, filling its window
          // with aliases. Model SQL DISTINCT ON before LIMIT here.
          const rows = grouped
            ? selected.filter(
                (row, index, all) =>
                  all.findIndex(
                    (other) =>
                      other.userId === row.userId &&
                      other.machineId === row.machineId,
                  ) === index,
              )
            : selected;
          grouped = false;
          return rows.slice(0, n);
        },
      });
      return {
        from: () => ({
          orderBy,
          where: () => ({ orderBy }),
        }),
      };
    },
  },
}));
mock.module("workflow/api", () => ({ start }));
const { schedulePendingReceiptSettlements } =
  await import("./verified-cleanup-maintenance-schedule");
test("existing maintenance dispatch is bounded, no inline fallback even after ambiguous start failure", async () => {
  const prior = process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
  try {
    delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    expect(await schedulePendingReceiptSettlements()).toBe(0);
    expect(queried).toBe(0);
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "hosting";
    expect(await schedulePendingReceiptSettlements()).toBe(0);
    expect(bound).toBe(8);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls.map((x) => x[1][0])).toEqual(["one", "two"]);
    start.mockClear();
    fail = false;
    expect(await schedulePendingReceiptSettlements()).toBe(2);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[0]![1][2]).toEqual(selected[1]);
  } finally {
    if (prior === undefined) delete process.env.ENTRY_HOSTING_BOXD_MACHINE_ID;
    else process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = prior;
  }
});
