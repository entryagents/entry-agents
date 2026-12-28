import { Boxd } from "@boxd-sh/sdk";
import type { BillingActivityPage, OrgUsage } from "@boxd-sh/sdk";
import { createHash } from "node:crypto";

export type BoxdCostWindow = { start: string; end: string };
export type BoxdMeteredMachine = {
  id: string;
  status: string;
  costMicro: number;
  complete: boolean;
  vcpuHours: number;
  ramGibHours: number;
  diskGibHours: number;
};
export type BoxdProviderCostReport = {
  window: BoxdCostWindow;
  fetchedAt: string;
  currency: "usd" | "eur";
  rates: {
    vcpuHourMicro: number;
    ramGibHourMicro: number;
    diskGibHourMicro: number;
  };
  totalCostMicro: number;
  meteringComplete: boolean;
  machines: BoxdMeteredMachine[];
  charges: {
    status: "complete" | "partial" | "unavailable";
    amountMicro: number | null;
  };
};

export const BOXD_COST_CACHE_MS = 300_000;
const MAX_PAGES = 4;
const PAGE_SIZE = 1000;
const MAX_MACHINES = 50_000;
const money = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const quantity = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;
const currencyOK = (v: unknown): v is "usd" | "eur" =>
  v === "usd" || v === "eur";

export function boxdCostWindow(now = Date.now()): BoxdCostWindow {
  const end = new Date(Math.floor(now / 1000) * 1000);
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  return { start: start.toISOString(), end: end.toISOString() };
}

function verifyUsage(report: OrgUsage, org: string, window: BoxdCostWindow) {
  if (
    report.orgId !== org ||
    !currencyOK(report.currency) ||
    report.period.start.toISOString() !== window.start ||
    report.period.end.toISOString() !== window.end ||
    !money(report.totalCostMicro) ||
    ![
      report.rates.vcpuHourMicro,
      report.rates.ramGibHourMicro,
      report.rates.diskGibHourMicro,
    ].every((n) => money(n) && n > 0) ||
    !Array.isArray(report.machines) ||
    report.machines.length > MAX_MACHINES
  )
    throw new Error("Invalid Boxd metered usage report");
  const ids = new Set<string>();
  let sum = 0;
  const machines = report.machines.map((m) => {
    if (
      !m.machineId ||
      ids.has(m.machineId) ||
      typeof m.status !== "string" ||
      !m.status ||
      !money(m.costMicro) ||
      ![m.vcpuHours, m.ramGibHours, m.diskGibHours].every(quantity) ||
      typeof m.complete !== "boolean"
    )
      throw new Error("Invalid Boxd metered machine");
    ids.add(m.machineId);
    sum += m.costMicro;
    return {
      id: m.machineId,
      status: m.status,
      costMicro: m.costMicro,
      complete: m.complete,
      vcpuHours: m.vcpuHours,
      ramGibHours: m.ramGibHours,
      diskGibHours: m.diskGibHours,
    };
  });
  if (!money(sum) || sum !== report.totalCostMicro)
    throw new Error("Boxd metered totals mismatch");
  return machines;
}

/** Separate posted charges from metered estimates. Pagination can be partial;
 * never quietly convert a transport error, duplicate page or malformed row to zero. */
async function readCharges(
  client: Boxd,
  org: string,
  window: BoxdCostWindow,
  currency: string,
): Promise<BoxdProviderCostReport["charges"]> {
  let amount = 0;
  let pageToken: string | undefined;
  const tokens = new Set<string>();
  const entries = new Set<string>();
  let seenPages = 0;
  for (let i = 0; i < MAX_PAGES; i++) {
    let page: BillingActivityPage;
    try {
      page = await client.orgs.billingActivityPage({
        org,
        since: new Date(window.start),
        until: new Date(window.end),
        pageSize: PAGE_SIZE,
        ...(pageToken ? { pageToken } : {}),
      });
      if (
        page.currency !== currency ||
        !Array.isArray(page.entries) ||
        page.entries.length > PAGE_SIZE
      )
        throw new Error("Invalid Boxd charge page");
      let pageAmount = 0;
      const pageIds = new Set<string>();
      for (const entry of page.entries) {
        const time = entry.createdAt.getTime();
        if (
          !entry.id ||
          entries.has(entry.id) ||
          pageIds.has(entry.id) ||
          !Number.isSafeInteger(entry.amountMicro) ||
          !Number.isFinite(time) ||
          time < Date.parse(window.start) ||
          time >= Date.parse(window.end)
        )
          throw new Error("Invalid Boxd billing activity");
        pageIds.add(entry.id);
        if (entry.kind === "usage_charge") {
          if (entry.amountMicro > 0)
            throw new Error("Invalid Boxd usage charge sign");
          pageAmount += -entry.amountMicro;
        }
      }
      if (!money(pageAmount) || !money(amount + pageAmount))
        throw new Error("Boxd charge sum overflow");
      amount += pageAmount;
      for (const id of pageIds) entries.add(id);
      seenPages++;
    } catch {
      return {
        status: seenPages ? "partial" : "unavailable",
        amountMicro: seenPages ? amount : null,
      };
    }
    if (page.nextPageToken === null)
      return { status: "complete", amountMicro: amount };
    if (
      typeof page.nextPageToken !== "string" ||
      !page.nextPageToken ||
      tokens.has(page.nextPageToken)
    )
      return { status: "partial", amountMicro: amount };
    tokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  }
  return { status: "partial", amountMicro: amount };
}

/** Fetch only the explicitly configured and authenticated default admin org.
 * No provider owner data leaves here. */
export async function readBoxdProviderCosts(
  client: Boxd,
  window: BoxdCostWindow,
  configuredOrg: string,
): Promise<BoxdProviderCostReport> {
  if (!configuredOrg)
    throw new Error("Boxd billing organization is not configured");
  const orgs = await client.orgs.list();
  const scope = orgs.filter(
    (o) => o.isAdmin === true && o.isDefault === true && o.id === configuredOrg,
  );
  if (scope.length !== 1 || !scope[0]?.id)
    throw new Error("Boxd cost organization is unverified");
  const org = scope[0].id;
  const report = await client.orgs.usage({
    org,
    since: new Date(window.start),
    until: new Date(window.end),
  });
  const machines = verifyUsage(report, org, window);
  const charges = await readCharges(client, org, window, report.currency);
  return {
    window,
    fetchedAt: new Date().toISOString(),
    currency: report.currency as "usd" | "eur",
    rates: {
      vcpuHourMicro: report.rates.vcpuHourMicro,
      ramGibHourMicro: report.rates.ramGibHourMicro,
      diskGibHourMicro: report.rates.diskGibHourMicro,
    },
    totalCostMicro: report.totalCostMicro,
    meteringComplete:
      report.complete === true && machines.every((m) => m.complete),
    machines,
    charges,
  };
}

let cached:
  | { key: string; at: number; promise: Promise<BoxdProviderCostReport> }
  | undefined;
let transport: { key: string; client: Boxd } | undefined;
export async function fetchBoxdProviderCosts(
  now = Date.now(),
): Promise<BoxdProviderCostReport> {
  // Process-local, bounded single-flight cache; never cached publicly or by
  // user-supplied org. Credential scope changes invalidate the entry.
  if (!process.env.BOXD_API_KEY && !process.env.BOXD_TOKEN)
    throw new Error("Boxd costs unavailable");
  const org = process.env.ENTRY_BOXD_BILLING_ORG_ID?.trim();
  if (!org) throw new Error("Boxd billing organization is not configured");
  const credentialKey = createHash("sha256")
    .update(
      JSON.stringify([
        process.env.BOXD_API_KEY ?? "",
        process.env.BOXD_TOKEN ?? "",
        process.env.BOXD_BASE_URL ?? "",
        process.env.BOXD_API_URL ?? "",
      ]),
    )
    .digest("hex");
  const window = boxdCostWindow(now);
  const key = JSON.stringify([credentialKey, org ?? "", window.start]);
  if (
    cached?.key === key &&
    now >= cached.at &&
    now - cached.at < BOXD_COST_CACHE_MS
  )
    return cached.promise;
  if (!transport || transport.key !== credentialKey)
    transport = {
      key: credentialKey,
      client: new Boxd({ timeout: 8000, maxRetries: 0 }),
    };
  const next = {
    key,
    at: now,
    promise: readBoxdProviderCosts(transport.client, window, org),
  };
  cached = next;
  // Short failure cache bounds repeated admin refreshes on provider outage.
  return next.promise;
}
