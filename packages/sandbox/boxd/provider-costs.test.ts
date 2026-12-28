import { expect, mock, test } from "bun:test";
import type { Boxd } from "@boxd-sh/sdk";
let fakeClient: Boxd;
let constructions = 0;
mock.module("@boxd-sh/sdk", () => ({
  Boxd: class {
    orgs: Boxd["orgs"];
    machines: Boxd["machines"];
    constructor() {
      constructions++;
      this.orgs = fakeClient.orgs;
      this.machines = fakeClient.machines;
    }
  },
}));
const { readBoxdProviderCosts, fetchBoxdProviderCosts, boxdCostWindow } =
  await import("./provider-costs.ts");
const now = Date.parse("2026-12-28T17:00:00Z");
const window = boxdCostWindow(now);
const org = "fixture-org";
function fixture(count = 2) {
  const calls: string[] = [];
  const rows = Array.from({ length: count }, (_, i) => ({
    machineId: `fixture-${i}`,
    status: i === 0 ? "running" : "deleted",
    costMicro: 100,
    complete: i !== 0,
    vcpuHours: 0.5,
    ramGibHours: 1,
    diskGibHours: 2,
    ownerId: "private-owner",
    ownerName: "private-name",
  }));
  const report = {
    orgId: org,
    currency: "eur",
    period: { start: new Date(window.start), end: new Date(window.end) },
    rates: {
      vcpuHourMicro: 39000,
      ramGibHourMicro: 12000,
      diskGibHourMicro: 80,
    },
    totalCostMicro: count * 100,
    complete: false,
    machines: rows,
  };
  const orgs = [{ id: org, isAdmin: true, isDefault: true }];
  const pages = [
    {
      currency: "eur",
      nextPageToken: null as string | null,
      entries: [
        {
          id: "usage",
          kind: "usage_charge",
          amountMicro: -250,
          createdAt: new Date(now - 1000),
        },
        {
          id: "grant",
          kind: "grant",
          amountMicro: 5000,
          createdAt: new Date(now - 1000),
        },
      ],
    },
  ];
  const inputs: unknown[] = [];
  const client = {
    orgs: {
      list: async () => {
        calls.push("list");
        return orgs;
      },
      usage: async (input: unknown) => {
        calls.push("usage");
        inputs.push(input);
        return report;
      },
      billingActivityPage: async (input: unknown) => {
        calls.push("billing");
        inputs.push(input);
        const index = calls.filter((c) => c === "billing").length - 1;
        const page = pages[index];
        if (!page) throw new Error("fixture unavailable");
        return page;
      },
    },
  } as unknown as Boxd;
  return { calls, rows, report, orgs, pages, inputs, client };
}
test("22,060-row provider report remains exact, native-currency estimate and posted charges independent", async () => {
  const f = fixture(22_060);
  const report = await readBoxdProviderCosts(f.client, window, org);
  expect(report.currency).toBe("eur");
  expect(report.machines).toHaveLength(22_060);
  expect(report.totalCostMicro).toBe(2_206_000);
  expect(report.meteringComplete).toBe(false);
  expect(report.charges).toEqual({ status: "complete", amountMicro: 250 });
  expect(f.calls).toEqual(["list", "usage", "billing"]);
  expect(report.machines[0]).not.toHaveProperty("ownerId");
  expect(report.machines[0]).not.toHaveProperty("ownerName");
  expect(f.inputs[0]).toMatchObject({
    org,
    since: new Date(window.start),
    until: new Date(window.end),
  });
});
test("missing scope, mismatched org/default/admin, currency/period/total/duplicate rows fail closed", async () => {
  for (const mode of [
    "scope",
    "org",
    "default",
    "admin",
    "currency",
    "period",
    "total",
    "duplicate",
  ]) {
    const f = fixture();
    if (mode === "org") f.report.orgId = "wrong";
    if (mode === "default") f.orgs[0]!.isDefault = false;
    if (mode === "admin") f.orgs[0]!.isAdmin = false;
    if (mode === "currency") f.report.currency = "gbp";
    if (mode === "period") f.report.period.end = new Date(now - 1000);
    if (mode === "total") f.report.totalCostMicro++;
    if (mode === "duplicate")
      f.report.machines[1]!.machineId = f.report.machines[0]!.machineId;
    await expect(
      readBoxdProviderCosts(f.client, window, mode === "scope" ? "" : org),
    ).rejects.toThrow();
    expect(f.calls).not.toContain("billing");
  }
});
test("billing cap produces explicit partial, failure is unavailable rather than fabricated zero", async () => {
  const f = fixture();
  f.pages[0]!.nextPageToken = "1";
  for (let i = 1; i < 5; i++)
    f.pages.push({
      currency: "eur",
      nextPageToken: String(i + 1),
      entries: [
        {
          id: `usage-${i}`,
          kind: "usage_charge",
          amountMicro: -100,
          createdAt: new Date(now - 1000),
        },
      ],
    });
  expect((await readBoxdProviderCosts(f.client, window, org)).charges).toEqual({
    status: "partial",
    amountMicro: 550,
  });
  expect(f.calls.filter((c) => c === "billing")).toHaveLength(4);
  const absent = fixture();
  absent.pages.length = 0;
  expect(
    (await readBoxdProviderCosts(absent.client, window, org)).charges,
  ).toEqual({ status: "unavailable", amountMicro: null });
  const duplicate = fixture();
  duplicate.pages[0]!.nextPageToken = "another";
  duplicate.pages.push(duplicate.pages[0]!);
  expect(
    (await readBoxdProviderCosts(duplicate.client, window, org)).charges,
  ).toEqual({ status: "partial", amountMicro: 250 });
});
test("credential/org/month cache is single-flight, 5min bounded, no new provider calls on refresh", async () => {
  const old = { ...process.env };
  try {
    process.env.BOXD_API_KEY = "fixture-only";
    process.env.ENTRY_BOXD_BILLING_ORG_ID = org;
    const f = fixture();
    fakeClient = f.client;
    const [a, b] = await Promise.all([
      fetchBoxdProviderCosts(now),
      fetchBoxdProviderCosts(now),
    ]);
    expect(a).toEqual(b);
    expect(f.calls).toEqual(["list", "usage", "billing"]);
    expect(constructions).toBe(1);
    await fetchBoxdProviderCosts(now + 30_000);
    expect(f.calls).toHaveLength(3);
    process.env.ENTRY_BOXD_BILLING_ORG_ID = "wrong";
    await expect(fetchBoxdProviderCosts(now + 30_000)).rejects.toThrow();
    expect(f.calls).toHaveLength(4);
  } finally {
    for (const key of ["BOXD_API_KEY", "ENTRY_BOXD_BILLING_ORG_ID"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  }
});
