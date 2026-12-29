import { createHash } from "node:crypto";
import type { Boxd, MachineUsage } from "@boxd-sh/sdk";
import { explicitAllocationEndpoint } from "./allocation-evidence.ts";
import { getBoxdMachineOrNull } from "./machine-identity.ts";

const PREFIX = "verified-cleanup:delete:v2:";
const LAG_MS = 25 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
export type VerifiedDeleteScope = {
  endpoint: string;
  account: string;
  zone: string;
  org: string;
  machine: string;
  owner: string;
  name: string;
};
type Receipt = VerifiedDeleteScope & { dispatchedAt: number; archive: string };
type ArchiveReceipt = { snapshotUrl: string; bytes: number };
const fields = [
  "endpoint",
  "account",
  "zone",
  "org",
  "machine",
  "owner",
  "name",
] as const;
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const present = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0;

export function encodeVerifiedDeleteReceipt(
  scope: VerifiedDeleteScope,
  archive: ArchiveReceipt,
  now = Date.now(),
) {
  if (
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    !present(archive.snapshotUrl) ||
    !Number.isSafeInteger(archive.bytes) ||
    archive.bytes <= 0 ||
    fields.some((f) => !/^[a-f0-9]{64}$/.test(scope[f]))
  )
    throw new Error("Invalid verified deletion scope");
  return (
    PREFIX +
    [
      now,
      crypto.randomUUID(),
      ...fields.map((f) => scope[f]),
      digest(JSON.stringify([archive.snapshotUrl, archive.bytes, now])),
    ].join(":")
  );
}
export function decodeVerifiedDeleteReceipt(marker: string): Receipt | null {
  if (!marker.startsWith(PREFIX)) return null;
  const [stamp, uuid, ...hashes] = marker.slice(PREFIX.length).split(":");
  const dispatchedAt = Number(stamp);
  if (
    !/^[0-9]{13}$/.test(stamp ?? "") ||
    !Number.isSafeInteger(dispatchedAt) ||
    !/^[0-9a-f-]{36}$/.test(uuid ?? "") ||
    hashes.length !== fields.length + 1 ||
    hashes.some((h) => !/^[a-f0-9]{64}$/.test(h))
  )
    return null;
  return {
    dispatchedAt,
    archive: hashes[fields.length]!,
    ...Object.fromEntries(fields.map((f, i) => [f, hashes[i]])),
  } as Receipt;
}

export function matchesVerifiedDeleteArchive(
  marker: string,
  archive: ArchiveReceipt,
  createdAt: Date,
): boolean {
  const receipt = decodeVerifiedDeleteReceipt(marker);
  return Boolean(
    receipt &&
    createdAt.getTime() === receipt.dispatchedAt &&
    receipt.archive ===
      digest(
        JSON.stringify([
          archive.snapshotUrl,
          archive.bytes,
          createdAt.getTime(),
        ]),
      ),
  );
}

/** Provider-derived scope only, never a guessed default org or guest identity. */
export async function captureVerifiedDeleteScope(
  client: Boxd,
  endpoint: string | undefined,
  machineId: string,
): Promise<VerifiedDeleteScope> {
  const origin = explicitAllocationEndpoint(endpoint);
  if (!origin)
    throw new Error(
      "Verified deletion requires an explicit HTTPS provider endpoint",
    );
  const [machine, account, config, orgs] = await Promise.all([
    client.machines.get(machineId),
    client.account.get(),
    client.account.config(),
    client.orgs.list(),
  ]);
  const orgId = machine.org?.id;
  if (
    machine.id !== machineId ||
    !present(machine.name) ||
    !present(orgId) ||
    !present(account.userId) ||
    !present(config.zone) ||
    orgs.filter((org) => org.id === orgId && org.isAdmin === true).length !== 1
  )
    throw new Error("Verified deletion provider scope is unproven");
  // Only provider usage exposes the machine's owner ID in this pinned SDK.
  const usage = await client.machines.usage(machineId, { org: orgId });
  if (
    usage.machineId !== machineId ||
    usage.name !== machine.name ||
    !present(usage.ownerId) ||
    !present(usage.status) ||
    usage.status === "deleted"
  )
    throw new Error("Verified deletion provider machine owner is unproven");
  return {
    endpoint: digest(origin),
    account: digest(account.userId),
    zone: digest(config.zone),
    org: digest(orgId),
    machine: digest(machineId),
    owner: digest(usage.ownerId),
    name: digest(machine.name),
  };
}
function matchesDeleted(
  usage: MachineUsage,
  receipt: Receipt,
  machineId: string,
) {
  return (
    usage.machineId === machineId &&
    present(usage.ownerId) &&
    present(usage.name) &&
    digest(usage.ownerId) === receipt.owner &&
    digest(usage.name) === receipt.name &&
    usage.status === "deleted" &&
    usage.complete === true
  );
}
function matchesPeriod(
  period: { start: Date; end: Date },
  receipt: Receipt,
  now: number,
) {
  const end = period.end?.getTime();
  const start = period.start?.getTime();
  return (
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start <= receipt.dispatchedAt &&
    // Provider receives an explicit until=now. Do not accept an older,
    // completed historical window even if it happens to span dispatch.
    end >= now - 30_000 &&
    end <= now + 30_000 &&
    start < end
  );
}

/** No deletion, no wake. Positive matching settled historical record, explicit
 * same admin organization and independent exact-ID absence are all required.
 * Generic 404 or historical omission never establishes deletion. */
export async function proveVerifiedDeleteReceipt(
  client: Boxd,
  endpoint: string | undefined,
  marker: string,
  machineId: string,
  now = Date.now(),
): Promise<boolean> {
  const receipt = decodeVerifiedDeleteReceipt(marker);
  const origin = explicitAllocationEndpoint(endpoint);
  if (
    !receipt ||
    !origin ||
    digest(origin) !== receipt.endpoint ||
    digest(machineId) !== receipt.machine ||
    now - receipt.dispatchedAt < LAG_MS ||
    now - receipt.dispatchedAt > 365 * DAY_MS
  )
    return false;
  const [account, config, orgs] = await Promise.all([
    client.account.get(),
    client.account.config(),
    client.orgs.list(),
  ]);
  if (
    !present(account.userId) ||
    !present(config.zone) ||
    digest(account.userId) !== receipt.account ||
    digest(config.zone) !== receipt.zone
  )
    return false;
  const scope = orgs.filter(
    (org) =>
      present(org.id) && digest(org.id) === receipt.org && org.isAdmin === true,
  );
  if (scope.length !== 1) return false;
  const orgId = scope[0]!.id;
  // Bounded window includes dispatch and the settlement point. A missing
  // record is not proof; a very old receipt stays quarantined.
  const since = new Date(receipt.dispatchedAt - DAY_MS);
  const until = new Date(now);
  const window = { org: orgId, since, until };
  const usage = await client.machines.usage(machineId, window);
  if (
    !matchesDeleted(usage, receipt, machineId) ||
    !matchesPeriod(usage.period, receipt, now)
  )
    return false;
  // Independent response echoes organization ID (GetVmUsage does not).
  const report = await client.orgs.usage(window);
  if (report.orgId !== orgId || !matchesPeriod(report.period, receipt, now))
    return false;
  const records = report.machines.filter((m) => m.machineId === machineId);
  if (records.length !== 1 || !matchesDeleted(records[0]!, receipt, machineId))
    return false;
  return (await getBoxdMachineOrNull(client, machineId)) === null;
}

/** An externally deleted legacy VM has no dispatch receipt or new archive.
 * Release only its exact positively deleted provider identity; never issue
 * DELETE, resume a machine, or infer deletion from absence alone. */
export async function proveLegacyDeletedBoxdReference(
  client: Boxd,
  endpoint: string | undefined,
  orgId: string | undefined,
  protectedMachineId: string | undefined,
  exact: { machineId: string; machineName: string; since: number },
  now = Date.now(),
): Promise<boolean> {
  if (
    !explicitAllocationEndpoint(endpoint) ||
    !present(orgId) ||
    !present(protectedMachineId) ||
    !present(exact.machineId) ||
    !present(exact.machineName) ||
    exact.machineId === protectedMachineId ||
    exact.machineId === exact.machineName ||
    !Number.isSafeInteger(exact.since) ||
    !Number.isSafeInteger(now) ||
    now - exact.since < LAG_MS ||
    now - exact.since > 31 * DAY_MS
  )
    return false;
  const [account, config, orgs] = await Promise.all([
    client.account.get(),
    client.account.config(),
    client.orgs.list(),
  ]);
  if (
    !present(account.userId) ||
    !present(config.zone) ||
    orgs.filter((org) => org.id === orgId && org.isAdmin === true).length !== 1
  )
    return false;
  const window = {
    org: orgId,
    since: new Date(exact.since),
    until: new Date(now),
  };
  const matchesWindow = (period: { start: Date; end: Date }) => {
    const start = period.start?.getTime();
    const end = period.end?.getTime();
    return (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      start <= exact.since &&
      start < end &&
      Math.abs(end - now) <= 30_000
    );
  };
  const matches = (usage: MachineUsage, owner: unknown) =>
    usage.machineId === exact.machineId &&
    usage.name === exact.machineName &&
    present(owner) &&
    usage.ownerId === owner &&
    usage.status === "deleted" &&
    usage.complete === true;
  const usage = await client.machines.usage(exact.machineId, window);
  if (!matches(usage, usage.ownerId) || !matchesWindow(usage.period))
    return false;
  const report = await client.orgs.usage(window);
  if (
    report.orgId !== orgId ||
    !matchesWindow(report.period) ||
    report.machines.length > 50_000
  )
    return false;
  const records = report.machines.filter(
    (item) => item.machineId === exact.machineId,
  );
  if (records.length !== 1 || !matches(records[0]!, usage.ownerId))
    return false;
  return (await getBoxdMachineOrNull(client, exact.machineId)) === null;
}
