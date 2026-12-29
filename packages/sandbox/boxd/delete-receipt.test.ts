import { expect, test } from "bun:test";
import type { Boxd } from "@boxd-sh/sdk";
import {
  captureVerifiedDeleteScope,
  decodeVerifiedDeleteReceipt,
  encodeVerifiedDeleteReceipt,
  matchesVerifiedDeleteArchive,
  proveVerifiedDeleteReceipt,
  proveLegacyDeletedBoxdReference,
} from "./delete-receipt.ts";

const dispatch = Date.parse("2026-12-28T15:00:00Z");
const now = dispatch + 26 * 60_000;
const endpoint = "https://example.invalid:9443";
const id = "fixture-machine-id";
function fixture() {
  const calls: Array<[string, unknown?]> = [];
  const provider = {
    machine: { id, name: "fixture-name", org: { id: "fixture-org" } },
    account: { userId: "fixture-account" },
    config: { zone: "fixture.example.invalid" },
    orgs: [{ id: "fixture-org", isAdmin: true, isDefault: false }],
    usage: {
      machineId: id,
      name: "fixture-name",
      ownerId: "fixture-owner",
      status: "running",
      complete: false,
      period: { start: new Date(dispatch - 1000), end: new Date(now) },
    },
    report: {
      orgId: "fixture-org",
      period: { start: new Date(dispatch - 1000), end: new Date(now) },
      machines: [] as unknown[],
    },
    getError: undefined as unknown,
  };
  const client = {
    machines: {
      get: async (machineId: string) => {
        calls.push(["get", machineId]);
        if (provider.getError) throw provider.getError;
        return provider.machine;
      },
      usage: async (machineId: string, params: unknown) => {
        calls.push(["usage", [machineId, params]]);
        return provider.usage;
      },
      delete: async () => {
        throw new Error("unexpected delete");
      },
    },
    account: {
      get: async () => {
        calls.push(["account"]);
        return provider.account;
      },
      config: async () => {
        calls.push(["config"]);
        return provider.config;
      },
    },
    orgs: {
      list: async () => {
        calls.push(["orgs"]);
        return provider.orgs;
      },
      usage: async (params: unknown) => {
        calls.push(["orgUsage", params]);
        return provider.report;
      },
    },
  } as unknown as Boxd;
  return { client, provider, calls };
}
async function settled() {
  const f = fixture();
  const scope = await captureVerifiedDeleteScope(f.client, endpoint, id);
  const marker = encodeVerifiedDeleteReceipt(
    scope,
    { snapshotUrl: "r2:fixture", bytes: 42 },
    dispatch,
  );
  f.provider.usage.status = "deleted";
  f.provider.usage.complete = true;
  f.provider.report.machines = [structuredClone(f.provider.usage)];
  f.provider.getError = { grpcCode: 5 };
  f.calls.length = 0;
  return { ...f, marker };
}
test("scope marker contains only digests and timestamp, positive historical proof exact org/account/owner ID", async () => {
  const f = await settled();
  for (const secret of [
    id,
    "fixture-org",
    "fixture-owner",
    "fixture-name",
    "fixture-account",
    endpoint,
  ])
    expect(f.marker).not.toContain(secret);
  expect(decodeVerifiedDeleteReceipt(f.marker)?.dispatchedAt).toBe(dispatch);
  expect(
    matchesVerifiedDeleteArchive(
      f.marker,
      { snapshotUrl: "r2:fixture", bytes: 42 },
      new Date(dispatch),
    ),
  ).toBe(true);
  expect(
    matchesVerifiedDeleteArchive(
      f.marker,
      { snapshotUrl: "r2:other", bytes: 42 },
      new Date(dispatch),
    ),
  ).toBe(false);
  expect(
    matchesVerifiedDeleteArchive(
      f.marker,
      { snapshotUrl: "r2:fixture", bytes: 43 },
      new Date(dispatch),
    ),
  ).toBe(false);
  expect(
    matchesVerifiedDeleteArchive(
      f.marker,
      { snapshotUrl: "r2:fixture", bytes: 42 },
      new Date(dispatch + 1),
    ),
  ).toBe(false);
  expect(
    await proveVerifiedDeleteReceipt(f.client, endpoint, f.marker, id, now),
  ).toBe(true);
  expect(f.calls.map((c) => c[0])).toEqual([
    "account",
    "config",
    "orgs",
    "usage",
    "orgUsage",
    "get",
  ]);
  expect(f.calls[3]?.[1]).toMatchObject([id, { org: "fixture-org" }]);
  expect(f.calls[4]?.[1]).toMatchObject({ org: "fixture-org" });
  expect(f.calls[5]).toEqual(["get", id]);
});
test("explicit endpoint and exact positive predispatch scope are required", async () => {
  for (const mode of [
    "implicit",
    "personal",
    "not-admin",
    "wrong-id",
    "unknown-owner",
    "deleted",
    "wrong-name",
    "wrong-org",
  ] as const) {
    const f = fixture();
    if (mode === "personal") f.provider.machine.org = null as never;
    if (mode === "not-admin") f.provider.orgs[0]!.isAdmin = false;
    if (mode === "wrong-id") f.provider.machine.id = "different";
    if (mode === "unknown-owner") f.provider.usage.ownerId = null as never;
    if (mode === "deleted") f.provider.usage.status = "deleted";
    if (mode === "wrong-name") f.provider.usage.name = "different";
    if (mode === "wrong-org") f.provider.orgs[0]!.id = "different";
    await expect(
      captureVerifiedDeleteScope(
        f.client,
        mode === "implicit" ? undefined : endpoint,
        id,
      ),
    ).rejects.toThrow();
  }
});
test("old malformed markers, early settlement, changed endpoint or ID never reach provider", async () => {
  const f = await settled();
  for (const [marker, host, machine, time] of [
    ["verified-cleanup:delete:old", endpoint, id, now],
    [f.marker + ":x", endpoint, id, now],
    [f.marker, endpoint, id, dispatch + 10_000],
    [f.marker, "https://other.invalid", id, now],
    [f.marker, endpoint, "other", now],
  ] as const)
    expect(
      await proveVerifiedDeleteReceipt(f.client, host, marker, machine, time),
    ).toBe(false);
  expect(f.calls).toEqual([]);
});
for (const mode of [
  "account",
  "zone",
  "admin",
  "org",
  "owner",
  "name",
  "id",
  "status",
  "incomplete",
  "period",
  "old-complete-window",
  "report-org",
  "report-missing",
  "report-duplicate",
  "report-owner",
  "report-status",
  "report-incomplete",
  "report-period",
  "machine-present",
] as const) {
  test("rejects reconciliation with " + mode + " mismatch", async () => {
    const f = await settled();
    const p = f.provider;
    const entry = p.report.machines[0] as typeof p.usage;
    switch (mode) {
      case "account":
        p.account.userId = "changed";
        break;
      case "zone":
        p.config.zone = "changed";
        break;
      case "admin":
        p.orgs[0]!.isAdmin = false;
        break;
      case "org":
        p.orgs[0]!.id = "changed";
        break;
      case "owner":
        p.usage.ownerId = "changed";
        break;
      case "name":
        p.usage.name = "changed";
        break;
      case "id":
        p.usage.machineId = "changed";
        break;
      case "status":
        p.usage.status = "hibernated";
        break;
      case "incomplete":
        p.usage.complete = false;
        break;
      case "period":
        p.usage.period.end = new Date(dispatch - 1);
        break;
      case "old-complete-window":
        p.usage.period.end = new Date(dispatch + 60_000);
        break;
      case "report-org":
        p.report.orgId = "changed";
        break;
      case "report-missing":
        p.report.machines = [];
        break;
      case "report-duplicate":
        p.report.machines.push(entry);
        break;
      case "report-owner":
        entry.ownerId = "changed";
        break;
      case "report-status":
        entry.status = "running";
        break;
      case "report-incomplete":
        entry.complete = false;
        break;
      case "report-period":
        p.report.period.start = new Date(dispatch + 1);
        break;
      case "machine-present":
        p.getError = undefined;
        break;
    }
    expect(
      await proveVerifiedDeleteReceipt(f.client, endpoint, f.marker, id, now),
    ).toBe(false);
    if (mode !== "machine-present")
      expect(f.calls.some((c) => c[0] === "get")).toBe(false);
  });
}
test("transport failure cannot substitute for definitive absence", async () => {
  const f = await settled();
  f.provider.getError = { grpcCode: 14 };
  await expect(
    proveVerifiedDeleteReceipt(f.client, endpoint, f.marker, id, now),
  ).rejects.toBeDefined();
});

const legacyExact = {
  machineId: id,
  machineName: "fixture-name",
  since: dispatch,
};
test("legacy proof reconciles exact deleted external VM without prior backup receipt or DELETE", async () => {
  const f = await settled();
  expect(
    await proveLegacyDeletedBoxdReference(
      f.client,
      endpoint,
      "fixture-org",
      "host",
      legacyExact,
      now,
    ),
  ).toBe(true);
  expect(f.calls.map((c) => c[0])).toEqual([
    "account",
    "config",
    "orgs",
    "usage",
    "orgUsage",
    "get",
  ]);
});
test("legacy proof refuses before provider when scope or immutable machine ID is invalid", async () => {
  const f = await settled();
  for (const [host, org, protectedId, exact] of [
    [undefined, "fixture-org", "host", legacyExact],
    [endpoint, undefined, "host", legacyExact],
    [endpoint, "fixture-org", undefined, legacyExact],
    [endpoint, "fixture-org", id, legacyExact],
    [
      endpoint,
      "fixture-org",
      "host",
      { ...legacyExact, machineId: "fixture-name" },
    ],
    [endpoint, "fixture-org", "host", { ...legacyExact, since: now - 1000 }],
    [
      endpoint,
      "fixture-org",
      "host",
      { ...legacyExact, since: now - 32 * 86400_000 },
    ],
  ] as const)
    expect(
      await proveLegacyDeletedBoxdReference(
        f.client,
        host,
        org,
        protectedId,
        exact,
        now,
      ),
    ).toBe(false);
  expect(f.calls).toEqual([]);
});
test.each([
  "no-admin",
  "unknown-owner",
  "wrong-id",
  "wrong-name",
  "hibernated",
  "incomplete",
  "old-window",
  "wrong-org",
  "missing",
  "duplicate",
  "different-owner",
  "report-incomplete",
  "still-live",
] as const)("legacy proof refuses %s", async (mode) => {
  const f = await settled();
  const p = f.provider;
  const entry = p.report.machines[0] as typeof p.usage;
  switch (mode) {
    case "no-admin":
      p.orgs[0]!.isAdmin = false;
      break;
    case "unknown-owner":
      p.usage.ownerId = "";
      break;
    case "wrong-id":
      p.usage.machineId = "other";
      break;
    case "wrong-name":
      p.usage.name = "other";
      break;
    case "hibernated":
      p.usage.status = "hibernated";
      break;
    case "incomplete":
      p.usage.complete = false;
      break;
    case "old-window":
      p.usage.period.end = new Date(now - 60000);
      break;
    case "wrong-org":
      p.report.orgId = "other";
      break;
    case "missing":
      p.report.machines = [];
      break;
    case "duplicate":
      p.report.machines.push(entry);
      break;
    case "different-owner":
      entry.ownerId = "other";
      break;
    case "report-incomplete":
      entry.complete = false;
      break;
    case "still-live":
      p.getError = undefined;
      break;
  }
  expect(
    await proveLegacyDeletedBoxdReference(
      f.client,
      endpoint,
      "fixture-org",
      "host",
      legacyExact,
      now,
    ),
  ).toBe(false);
});
test("legacy provider timeout is not deletion evidence", async () => {
  const f = await settled();
  f.provider.getError = new Error("timeout");
  await expect(
    proveLegacyDeletedBoxdReference(
      f.client,
      endpoint,
      "fixture-org",
      "host",
      legacyExact,
      now,
    ),
  ).rejects.toThrow("timeout");
});
