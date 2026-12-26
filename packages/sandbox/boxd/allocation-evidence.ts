import { createHash } from "node:crypto";
import type { Boxd } from "@boxd-sh/sdk";

export type BoxdAllocationScope = {
  explicitEndpoint: string | null;
  accountDigest: string | null;
  clusterZone: string | null;
  // SDK create defaults to the API key/default org, not a proven org ID.
  organizationScope: "implicit-unverified";
};

export type BoxdCreatedCandidate = {
  machineId: string;
  machineName: string;
  observedVcpus: number | null;
  observedMemoryBytes: number | null;
  organizationDigest: string | null;
  organizationScope: "organization" | "personal" | "unknown";
};

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function explicitAllocationEndpoint(
  value: string | undefined,
): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Read-only identity metadata from pinned SDK; failure is recorded unknown,
 * never guessed from the current credentials or a generic production URL. */
export async function observeAllocationScope(
  client: Boxd,
  endpoint: string | undefined,
): Promise<BoxdAllocationScope> {
  // Metadata is enrichment, not a prerequisite for a normal allocation.
  // A slow control plane must not add another full SDK deadline to startup.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observations = Promise.all([
    Promise.resolve()
      .then(() => client.account.get())
      .catch(() => null),
    Promise.resolve()
      .then(() => client.account.config())
      .catch(() => null),
  ] as const);
  const [account, config] = await Promise.race([
    observations,
    new Promise<readonly [null, null]>((resolve) => {
      timer = setTimeout(() => resolve([null, null]), 2_000);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  return {
    explicitEndpoint: explicitAllocationEndpoint(endpoint),
    accountDigest:
      typeof account?.userId === "string" && account.userId
        ? digest(account.userId)
        : null,
    clusterZone:
      typeof config?.zone === "string" &&
      /^[a-z0-9.-]{1,253}$/i.test(config.zone)
        ? config.zone
        : null,
    organizationScope: "implicit-unverified",
  };
}

export function captureCreatedCandidate(
  machine: Awaited<ReturnType<Boxd["machines"]["create"]>>,
): BoxdCreatedCandidate {
  const observedVcpus = positiveInteger(machine.resources?.vcpu);
  const observedMemoryBytes = positiveInteger(machine.resources?.memoryBytes);
  // The SDK fallback to a partial create response fabricates null org and
  // zero resources. That is not evidence of personal ownership.
  const org = machine.org?.id;
  return {
    machineId: machine.id,
    machineName: machine.name,
    observedVcpus,
    observedMemoryBytes,
    organizationDigest: typeof org === "string" && org ? digest(org) : null,
    organizationScope:
      typeof org === "string" && org
        ? "organization"
        : observedVcpus && observedMemoryBytes && machine.org === null
          ? "personal"
          : "unknown",
  };
}
