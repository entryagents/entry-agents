import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decodeVerifiedDeleteReceipt,
  encodeVerifiedDeleteReceipt,
  proveVerifiedDeleteReceipt,
} from "../../../../packages/sandbox/boxd/delete-receipt";
import {
  selectAdmissionReceiptCandidates,
  settleAdmissionReceipts,
  type AdmissionReceiptCandidate,
} from "./admission-receipt-settlement";
import { assessSandboxAdmission } from "./admission-policy";

const now = Date.now();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const endpoint = "https://fixture.boxd.invalid";
const archive = { snapshotUrl: "r2:fixture", bytes: 42 };
const oldMachine = "old-machine";
const owner = "remote-owner";
const scope = {
  endpoint: sha(endpoint),
  account: sha("account"),
  zone: sha("zone"),
  org: sha("organization"),
  machine: sha(oldMachine),
  owner: sha(owner),
  name: sha(oldMachine),
};
const marker = encodeVerifiedDeleteReceipt(scope, archive, now - 26 * 60_000);
const old = {
  id: "old-session",
  lifecycleRunId: marker,
  lifecycleVersion: 0,
  lifecycleState: "hibernating",
  sandboxState: {
    type: "boxd",
    machineId: oldMachine,
    machineName: oldMachine,
  },
};
const select = (
  rows: Parameters<typeof selectAdmissionReceiptCandidates>[0]["rows"],
  extra: Partial<Parameters<typeof selectAdmissionReceiptCandidates>[0]> = {},
) =>
  selectAdmissionReceiptCandidates({
    rows,
    requestId: "queue",
    requestSessionId: "new",
    admissionSessionIds: new Set(),
    protectedMachineId: "hosting",
    now,
    decode: decodeVerifiedDeleteReceipt,
    ...extra,
  });
const expected = [
  {
    sessionId: old.id,
    machineId: oldMachine,
    marker,
    machineName: oldMachine,
    group: [{ id: old.id, lifecycleVersion: 0 }],
  },
];
describe("bounded admission receipt selection", () => {
  test("only exact mature receipt, duplicate group represented once", () => {
    expect(select([old])).toEqual(expected);
    expect(select([old, { ...old, id: "old-alias" }])).toEqual([
      {
        ...expected[0],
        group: [
          { id: old.id, lifecycleVersion: 0 },
          { id: "old-alias", lifecycleVersion: 0 },
        ],
      },
    ]);
    expect(select([old], { protectedMachineId: undefined })).toEqual([]);
    expect(select([old], { protectedMachineId: oldMachine })).toEqual([]);
    expect(select([old], { requestSessionId: old.id })).toEqual([]);
    expect(select([old], { admissionSessionIds: new Set([old.id]) })).toEqual(
      [],
    );
    expect(select([old], { now: now - 2 * 60_000 })).toEqual([]);
  });
  test("unbound or conflicting aliases, writers, wrong receipt remain held", () => {
    for (const row of [
      { ...old, lifecycleRunId: null },
      { ...old, lifecycleRunId: "verified-cleanup:delete:legacy" },
      { ...old, lifecycleState: "archived" },
      { ...old, activeSandboxCommand: "writer" },
      { ...old, sandboxProvisioningRunId: "provisioning" },
      {
        ...old,
        sandboxState: {
          type: "boxd",
          machineId: "other",
          machineName: oldMachine,
        },
      },
    ])
      expect(select([row])).toEqual([]);
    expect(
      select([
        old,
        {
          ...old,
          id: "alias",
          sandboxState: {
            type: "boxd",
            sandboxId: oldMachine,
            machineName: oldMachine,
          },
        },
      ]),
    ).toEqual([]);
    expect(
      select([
        old,
        {
          ...old,
          id: "alias",
          sandboxState: { type: "boxd", machineName: oldMachine },
        },
      ]),
    ).toEqual([]);
    expect(
      select([old, { ...old, id: "alias", lifecycleRunId: null }]),
    ).toEqual([]);
  });
  test("same machine with conflicting alias names never authorizes receipt settlement", () => {
    const renamed = {
      ...old,
      id: "renamed",
      sandboxState: {
        type: "boxd",
        machineId: oldMachine,
        machineName: "different-name",
      },
    };
    expect(select([old, renamed])).toEqual([]);
    expect(select([renamed, old])).toEqual([]);
  });
  test("actual SDK proof plus safe admission accounting, mock provider, no real IO", async () => {
    let retired = false;
    let archiveVerified = false;
    let positiveHistory = false;
    let exactAbsence = true;
    let proofCalls = 0;
    const usage = {
      machineId: oldMachine,
      ownerId: owner,
      name: oldMachine,
      status: "deleted",
      complete: true,
      period: { start: new Date(now - 86400000), end: new Date(now) },
    };
    const client = {
      account: {
        get: async () => ({ userId: "account" }),
        config: async () => ({ zone: "zone" }),
      },
      orgs: {
        list: async () => [{ id: "organization", isAdmin: true }],
        usage: async () => ({
          orgId: "organization",
          period: usage.period,
          machines: positiveHistory ? [usage] : [],
        }),
      },
      machines: {
        usage: async () => ({ ...usage, complete: positiveHistory }),
        get: async () => {
          if (exactAbsence) throw { grpcCode: 5 };
          return { id: oldMachine };
        },
      },
    } as unknown as Parameters<typeof proveVerifiedDeleteReceipt>[0];
    const assess = () =>
      assessSandboxAdmission({
        now: new Date(now),
        requestId: "queue",
        rows: [
          {
            id: "queue",
            sessionId: "new",
            sequence: 1,
            status: "waiting",
            requestedVcpus: 1,
            expiresAt: new Date(now + 60000),
          },
        ],
        physicalSessions: [
          ...Array.from({ length: 5 }, (_, i) => ({
            id: "live-" + i,
            handle: "boxd:live-" + i,
            vcpus: 1,
            hasLegacyWriter: false,
          })),
          {
            id: old.id,
            handle: retired ? null : "boxd:" + oldMachine,
            vcpus: 1,
            hasLegacyWriter: !retired,
          },
        ],
        maxVms: 6,
        maxVcpus: 8,
      });
    const settle = async (candidate: AdmissionReceiptCandidate) => {
      proofCalls++;
      if (
        !(await proveVerifiedDeleteReceipt(
          client,
          endpoint,
          candidate.marker,
          candidate.machineId,
          now,
        )) ||
        !archiveVerified
      )
        return false;
      retired = true;
      return true;
    };
    expect(assess().status).toBe("waiting");
    expect(await settleAdmissionReceipts(select([old]), settle)).toBe(false);
    expect(assess().status).toBe("waiting");
    positiveHistory = true;
    expect(await settleAdmissionReceipts(select([old]), settle)).toBe(false);
    expect(assess().status).toBe("waiting");
    archiveVerified = true;
    exactAbsence = false;
    expect(await settleAdmissionReceipts(select([old]), settle)).toBe(false);
    expect(assess().status).toBe("waiting");
    exactAbsence = true;
    expect(await settleAdmissionReceipts(select([old]), settle)).toBe(true);
    expect(assess()).toEqual({ status: "admit", activeVms: 5, activeVcpus: 5 });
    expect(proofCalls).toBe(4);
    expect(archive.bytes).toBe(42);
  });
  test("provider exceptions do not release and at most two attempts run", async () => {
    let calls = 0;
    expect(
      await settleAdmissionReceipts(
        [...expected, ...expected, ...expected],
        async () => {
          calls++;
          throw new Error("provider offline");
        },
      ),
    ).toBe(false);
    expect(calls).toBe(2);
  });
});
