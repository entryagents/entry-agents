import { beforeEach, expect, mock, test } from "bun:test";
import type { BoxdProviderCostReport } from "@entry-agents/sandbox";

let actor: string | null,
  dbCalls: number,
  isAdmin: boolean,
  refs: Array<{ machineId: string; userId: string }>;
const report: BoxdProviderCostReport = {
  window: { start: "2026-12-01T00:00:00Z", end: "2026-12-28T00:00:00Z" },
  fetchedAt: "2026-12-28T00:00:01Z",
  currency: "usd",
  rates: { vcpuHourMicro: 47000, ramGibHourMicro: 14000, diskGibHourMicro: 96 },
  totalCostMicro: 600,
  meteringComplete: false,
  machines: [
    {
      id: "host",
      status: "running",
      costMicro: 100,
      complete: false,
      vcpuHours: 1,
      ramGibHours: 2,
      diskGibHours: 3,
    },
    {
      id: "workspace",
      status: "hibernated",
      costMicro: 200,
      complete: false,
      vcpuHours: 1,
      ramGibHours: 2,
      diskGibHours: 3,
    },
    {
      id: "private-deleted-id",
      status: "deleted",
      costMicro: 300,
      complete: true,
      vcpuHours: 1,
      ramGibHours: 2,
      diskGibHours: 3,
    },
  ],
  charges: { status: "complete", amountMicro: 590 },
};
const fetchBoxdProviderCosts = mock(async () => report);
mock.module("@entry-agents/sandbox", () => ({ fetchBoxdProviderCosts }));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => (actor ? { user: { id: actor } } : null),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => isAdmin }));
mock.module("@/lib/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => {
          dbCalls++;
          return [{ debitCents: "123" }];
        },
      }),
    }),
    selectDistinct: () => ({
      from: () => ({
        where: () => ({
          limit: async (limit: number) => {
            dbCalls++;
            expect(limit).toBe(5001);
            return refs;
          },
        }),
      }),
    }),
  },
}));
const { GET } = await import("./route");
const envKeys = [
  "ENTRY_BOXD_BILLING_ORG_ID",
  "ENTRY_HOSTING_BOXD_MACHINE_ID",
] as const;
const old = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
function withConfigured<T>(fn: () => Promise<T>): Promise<T> {
  process.env.ENTRY_BOXD_BILLING_ORG_ID = "fixture-org";
  process.env.ENTRY_HOSTING_BOXD_MACHINE_ID = "host";
  return fn().finally(() => {
    for (const k of envKeys)
      if (old[k] === undefined) delete process.env[k];
      else process.env[k] = old[k];
  });
}
beforeEach(() => {
  actor = "fixture-admin";
  isAdmin = true;
  dbCalls = 0;
  refs = [
    { machineId: "host", userId: "private-user" },
    { machineId: "workspace", userId: "private-user" },
  ];
  fetchBoxdProviderCosts.mockClear();
});
test("unauthenticated and non-admin denied before provider and database", async () =>
  withConfigured(async () => {
    actor = null;
    expect((await GET()).status).toBe(401);
    actor = "user";
    isAdmin = false;
    expect((await GET()).status).toBe(401);
    expect(fetchBoxdProviderCosts).not.toHaveBeenCalled();
    expect(dbCalls).toBe(0);
  }));
test("admin sees aggregate distinct actual cost and booked credit, no deleted/provider owner ids", async () =>
  withConfigured(async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toMatchObject({
      configured: true,
      retailDebitCents: 123,
      provider: {
        totalCostMicro: 600,
        charges: { status: "complete", amountMicro: 590 },
        groups: {
          hosting: { count: 1, costMicro: 100 },
          workspace: { count: 1, costMicro: 200 },
          unattributed: { count: 1, costMicro: 300, deletedCount: 1 },
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain("private-deleted-id");
    expect(JSON.stringify(body)).not.toContain("private-user");
  }));
test("missing scope skips provider; provider failure does not return fake zero or raw error", async () =>
  withConfigured(async () => {
    delete process.env.ENTRY_BOXD_BILLING_ORG_ID;
    let body = await (await GET()).json();
    expect(body).toMatchObject({
      configured: false,
      provider: null,
      retailDebitCents: 123,
    });
    expect(fetchBoxdProviderCosts).not.toHaveBeenCalled();
    process.env.ENTRY_BOXD_BILLING_ORG_ID = "fixture-org";
    fetchBoxdProviderCosts.mockRejectedValueOnce(
      new Error("PRIVATE-SECRET fixture"),
    );
    body = await (await GET()).json();
    expect(body).toMatchObject({
      configured: true,
      provider: null,
      retailDebitCents: 123,
    });
    expect(JSON.stringify(body)).not.toContain("PRIVATE-SECRET");
  }));
test("attribution overflow preserves all provider totals without falsely classifying workspace costs", async () =>
  withConfigured(async () => {
    refs = Array.from({ length: 5001 }, (_, i) => ({
      machineId: `fixture-${i}`,
      userId: "u",
    }));
    const body = await (await GET()).json();
    expect(body.provider).toMatchObject({
      attributionAvailable: false,
      totalCostMicro: 600,
      groups: {
        workspace: { count: 0 },
        hosting: { costMicro: 100 },
        unattributed: { costMicro: 500 },
      },
    });
  }));
