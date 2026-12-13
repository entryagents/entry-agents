export interface PaymentBreakdownRow {
  key: string;
  label: string;
  count: number;
  usdCents: number;
  sharePct: number;
}

export interface RecentPaymentRow {
  id: string;
  reference: string;
  userId: string | null;
  username: string | null;
  email: string | null;
  kind: "plan_pass" | "subscription" | "topup";
  planId: string | null;
  currency: string;
  paidAmount: string | null;
  usdCents: number;
  paymentMethod: string;
  createdAt: string;
}

export interface AdminPaymentTelemetry {
  totalPayments: number;
  totalUsdCents: number;
  byCurrency: PaymentBreakdownRow[];
  byMethod: PaymentBreakdownRow[];
  byKind: PaymentBreakdownRow[];
  recentPayments: RecentPaymentRow[];
}

export interface RawPaymentEventInput {
  id: string;
  createdAt: Date | string;
  payload: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeKind(
  rawKind: string | null,
  reference: string,
): "plan_pass" | "subscription" | "topup" {
  if (rawKind === "topup" || reference.startsWith("topup_")) return "topup";
  if (rawKind === "plan_pass" || reference.startsWith("pass_")) {
    return "plan_pass";
  }
  return "subscription";
}

function formatMethodLabel(raw: string): string {
  switch (raw.toLowerCase()) {
    case "bank_transfer":
    case "transfer":
      return "Bank transfer";
    case "card":
      return "Card";
    case "ussd":
      return "USSD";
    case "unknown":
      return "Unspecified";
    default:
      return raw.replaceAll("_", " ");
  }
}

function formatKindLabel(kind: "plan_pass" | "subscription" | "topup"): string {
  switch (kind) {
    case "plan_pass":
      return "One-time pass";
    case "subscription":
      return "Legacy subscription";
    case "topup":
      return "Credit top-up";
  }
}

/** Pure aggregator for successful Bachs charge events, testable without DB. */
export function aggregatePaymentTelemetry(
  events: RawPaymentEventInput[],
  userLookup: Map<string, { username: string; email: string | null }>,
): AdminPaymentTelemetry {
  const currencyMap = new Map<string, { count: number; usdCents: number }>();
  const methodMap = new Map<string, { count: number; usdCents: number }>();
  const kindMap = new Map<
    "plan_pass" | "subscription" | "topup",
    { count: number; usdCents: number }
  >();

  let totalUsdCents = 0;
  const recentPayments: RecentPaymentRow[] = [];

  for (const event of events) {
    const p = asRecord(event.payload);
    const reference = asString(p.reference) ?? event.id;
    const userId = asString(p.metadataUserId);
    const kind = normalizeKind(asString(p.metadataKind), reference);
    const planId = asString(p.metadataPlanId);
    const currency = (
      asString(p.paidCurrency) ??
      asString(p.currency) ??
      "USD"
    ).toUpperCase();
    const paidAmount = asString(p.paidAmount) ?? asString(p.amount);
    const paymentMethod = (
      asString(p.paymentMethod) ?? "unknown"
    ).toLowerCase();
    const usdCents = Math.max(
      0,
      Math.round(
        asNumber(p.metadataUsdAmountCents) ??
          asNumber(p.fallbackAmountCents) ??
          0,
      ),
    );

    totalUsdCents += usdCents;

    const cur = currencyMap.get(currency) ?? { count: 0, usdCents: 0 };
    cur.count += 1;
    cur.usdCents += usdCents;
    currencyMap.set(currency, cur);

    const met = methodMap.get(paymentMethod) ?? { count: 0, usdCents: 0 };
    met.count += 1;
    met.usdCents += usdCents;
    methodMap.set(paymentMethod, met);

    const knd = kindMap.get(kind) ?? { count: 0, usdCents: 0 };
    knd.count += 1;
    knd.usdCents += usdCents;
    kindMap.set(kind, knd);

    const user = userId ? userLookup.get(userId) : undefined;
    const createdAt =
      event.createdAt instanceof Date
        ? event.createdAt.toISOString()
        : new Date(event.createdAt).toISOString();

    if (recentPayments.length < 40) {
      recentPayments.push({
        id: event.id,
        reference,
        userId,
        username: user?.username ?? null,
        email: user?.email ?? null,
        kind,
        planId,
        currency,
        paidAmount,
        usdCents,
        paymentMethod,
        createdAt,
      });
    }
  }

  const totalPayments = events.length;
  const toRows = <T extends string>(
    map: Map<T, { count: number; usdCents: number }>,
    labelFor: (key: T) => string,
  ): PaymentBreakdownRow[] =>
    Array.from(map.entries())
      .map(([key, stats]) => ({
        key,
        label: labelFor(key),
        count: stats.count,
        usdCents: stats.usdCents,
        sharePct:
          totalPayments > 0
            ? Math.round((stats.count / totalPayments) * 100)
            : 0,
      }))
      .sort((a, b) => b.count - a.count || b.usdCents - a.usdCents);

  return {
    totalPayments,
    totalUsdCents,
    byCurrency: toRows(currencyMap, (k) => k),
    byMethod: toRows(methodMap, formatMethodLabel),
    byKind: toRows(kindMap, formatKindLabel),
    recentPayments,
  };
}
