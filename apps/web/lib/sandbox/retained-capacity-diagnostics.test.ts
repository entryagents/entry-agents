import { expect, test } from "bun:test";
import { summarizeRetainedCapacity } from "./retained-capacity-diagnostics";
import { assessSandboxAdmission } from "./admission-policy";

const ref = (userId: string, sandboxState: unknown) => ({
  userId,
  username: userId,
  sandboxState,
});

test("owner totals dedupe exact IDs/known aliases, separate unresolved names, retired refs and protected host", () => {
  const rows = [
    ref("owner-a", {
      type: "boxd",
      machineId: "listed-id",
      machineName: "listed-name",
      allocatedVcpus: 1,
    }),
    ref("owner-a", { type: "boxd", machineName: "listed-name" }),
    ref("owner-a", {
      type: "boxd",
      machineId: "not-listed-id",
      allocatedVcpus: 2,
    }),
    ref("owner-a", { type: "boxd", machineName: "unbound-name" }),
    ref("owner-a", { type: "boxd", machineName: "unbound-name" }),
    ref("owner-a", {
      type: "boxd",
      machineId: "protected-id",
      allocatedVcpus: 1,
    }),
    ref("owner-a", { type: "modal", volumeName: "retired-volume" }),
    ref("owner-a", { type: "novita", sandboxId: "retired-id" }),
    ref("owner-b", { type: "boxd", machineId: "listed-id", allocatedVcpus: 1 }),
  ];
  const before = structuredClone(rows);
  const report = summarizeRetainedCapacity(
    rows,
    [{ id: "listed-id" }, { id: "protected-id" }],
    "protected-id",
  );
  expect(report).toEqual([
    {
      userId: "owner-a",
      username: "owner-a",
      exactBoxdIds: 2,
      listedExactIds: 1,
      unlistedExactIds: 1,
      unresolvedBoxdNames: 1,
      unknownBoxdSize: 2,
      retiredSessionRefs: 2,
      protectedHostingRefs: 1,
      conflictingOwnerIds: 1,
    },
    {
      userId: "owner-b",
      username: "owner-b",
      exactBoxdIds: 1,
      listedExactIds: 1,
      unlistedExactIds: 0,
      unresolvedBoxdNames: 0,
      unknownBoxdSize: 0,
      retiredSessionRefs: 0,
      protectedHostingRefs: 0,
      conflictingOwnerIds: 1,
    },
  ]);
  expect(rows).toEqual(before);
  expect(JSON.stringify(report)).not.toContain("listed-id");
  expect(JSON.stringify(report)).not.toContain("unbound-name");
});

test("inventory unavailable is not omission and omission does not release admission capacity", () => {
  const row = ref("owner", {
    type: "boxd",
    machineId: "retained",
    allocatedVcpus: 1,
  });
  expect(summarizeRetainedCapacity([row], null)[0]).toMatchObject({
    exactBoxdIds: 1,
    listedExactIds: null,
    unlistedExactIds: null,
  });
  expect(summarizeRetainedCapacity([row], [])[0]).toMatchObject({
    exactBoxdIds: 1,
    listedExactIds: 0,
    unlistedExactIds: 1,
  });
  const now = new Date();
  expect(
    assessSandboxAdmission({
      now,
      requestId: "waiting",
      rows: [
        {
          id: "waiting",
          sessionId: "new",
          status: "waiting",
          sequence: 1,
          requestedVcpus: 1,
          expiresAt: new Date(now.getTime() + 60000),
        },
      ],
      physicalSessions: [
        {
          id: "historic",
          handle: "boxd:retained",
          vcpus: 1,
          hasLegacyWriter: false,
        },
      ],
      maxVms: 1,
      maxVcpus: 1,
    }),
  ).toEqual({ status: "waiting", position: 1, activeVms: 1, activeVcpus: 1 });
});

test("a name-only reference cannot inherit another owner's ID or an ambiguous same-owner ID", () => {
  const report = summarizeRetainedCapacity(
    [
      ref("a", {
        type: "boxd",
        machineId: "other-owner-id",
        machineName: "shared",
        allocatedVcpus: 1,
      }),
      ref("b", { type: "boxd", machineName: "shared", allocatedVcpus: 1 }),
      ref("b", {
        type: "boxd",
        machineId: "id-b1",
        machineName: "ambiguous",
        allocatedVcpus: 1,
      }),
      ref("b", {
        type: "boxd",
        machineId: "id-b2",
        machineName: "ambiguous",
        allocatedVcpus: 1,
      }),
      ref("b", { type: "boxd", machineName: "ambiguous", allocatedVcpus: 1 }),
      ref("b", {
        type: "boxd",
        machineId: "host",
        machineName: "host-name",
        allocatedVcpus: 1,
      }),
      ref("b", { type: "boxd", machineName: "host-name" }),
    ],
    [{ id: "other-owner-id" }, { id: "host" }],
    "host",
  );
  const a = report.find((owner) => owner.userId === "a")!;
  const b = report.find((owner) => owner.userId === "b")!;
  expect(a).toMatchObject({
    exactBoxdIds: 1,
    listedExactIds: 1,
    unresolvedBoxdNames: 0,
  });
  expect(b).toMatchObject({
    exactBoxdIds: 2,
    listedExactIds: 0,
    unlistedExactIds: 2,
    unresolvedBoxdNames: 2,
    protectedHostingRefs: 1,
    conflictingOwnerIds: 0,
  });
});
