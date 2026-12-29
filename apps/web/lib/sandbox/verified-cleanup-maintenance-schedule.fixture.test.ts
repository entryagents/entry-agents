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
const sessions = new Proxy({}, { get: (_, key) => String(key) });
let queried = 0;
let bound = 0;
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
  {
    sessionId: "alias",
    userId: "a",
    machineId: "one-vm",
    lifecycleVersion: 1,
    marker: receipt("one-vm"),
  },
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
  sql: (s: TemplateStringsArray, ...x: unknown[]) => [s, x],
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
    select: (columns: Record<string, unknown>) => {
      queried++;
      expect(Object.keys(columns).sort()).toEqual([
        "lifecycleVersion",
        "machineId",
        "marker",
        "sessionId",
        "userId",
      ]);
      return {
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async (n: number) => {
                bound = n;
                return selected;
              },
            }),
          }),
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
