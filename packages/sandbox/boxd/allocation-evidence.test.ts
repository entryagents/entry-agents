import { expect, test } from "bun:test";
import type { Boxd } from "@boxd-sh/sdk";
import {
  captureCreatedCandidate,
  explicitAllocationEndpoint,
  observeAllocationScope,
} from "./allocation-evidence";
test("explicit endpoint is safe and does not infer default cluster", () => {
  expect(explicitAllocationEndpoint(undefined)).toBeNull();
  expect(
    explicitAllocationEndpoint("https://user:secret@example.invalid"),
  ).toBeNull();
  expect(
    explicitAllocationEndpoint("https://example.invalid/?secret=1"),
  ).toBeNull();
  expect(explicitAllocationEndpoint("https://example.invalid:9443")).toBe(
    "https://example.invalid:9443",
  );
});
test("pinned SDK metadata is digested, unknown org not invented", async () => {
  const client = {
    account: {
      get: async () => ({ userId: "private-account" }),
      config: async () => ({ zone: "cluster.invalid" }),
    },
  } as unknown as Boxd;
  const scope = await observeAllocationScope(
    client,
    "https://example.invalid:9443",
  );
  expect(scope).toMatchObject({
    explicitEndpoint: "https://example.invalid:9443",
    clusterZone: "cluster.invalid",
    organizationScope: "implicit-unverified",
  });
  expect(scope.accountDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(scope)).not.toContain("private-account");
});
test("SDK partial create response is not interpreted as personal org or exact size", () => {
  const partial = {
    id: "vm",
    name: "stable",
    resources: { vcpu: 0, memoryBytes: 0 },
    org: null,
  } as unknown as Awaited<ReturnType<Boxd["machines"]["create"]>>;
  expect(captureCreatedCandidate(partial)).toEqual({
    machineId: "vm",
    machineName: "stable",
    observedVcpus: null,
    observedMemoryBytes: null,
    organizationDigest: null,
    organizationScope: "unknown",
  });
});
