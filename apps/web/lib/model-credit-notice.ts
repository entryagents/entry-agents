import { normalizePlanId } from "@/lib/billing/plans";

/** Account-specific, authoritative model credit values from /api/models.
 * The balance is shared across models, not a separate per-model allowance. */
export interface ModelCreditValues {
  accountId: string;
  planId: string;
  creditBalanceCents: number;
  dealsUpdatedAt: string;
  byModel: Record<string, number>;
}

export interface ModelCreditNotice {
  accountId: string;
  planId: string;
  modelId: string;
  multiplier: number;
  /** Spendable credit observed with this exact model-rate response. */
  creditBalanceCents: number;
  fingerprint: string;
  title: string;
  description: string;
  short: string;
}

/** The tariff is represented on the server as String(multiplier). Multiply
 * that canonical decimal by integer cents before flooring so binary floating
 * error cannot remove or add a displayed cent. This never changes a debit. */
function floorModelPriceUsageCents(
  credit: number,
  multiplier: number,
): number | null {
  const [mantissa, exponent = "0"] = String(multiplier).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const shift = Number(exponent) - fraction.length;
  const numerator = BigInt(credit) * BigInt(whole + fraction);
  // The web app targets ES2017; BigInt literals require ES2020.
  // oxlint-disable-next-line unicorn/prefer-bigint-literals
  const ten = BigInt(10);
  const floored =
    shift >= 0
      ? numerator * ten ** BigInt(shift)
      : numerator / ten ** BigInt(-shift);
  return floored <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(floored) : null;
}

/** Keep the cent remainder separate from whole dollars. The quote accepts
 * safe-integer cents, and division alone can round a very large amount up
 * by a cent even after exact tariff arithmetic. Ordinary USD formatting
 * remains identical (en-US grouping and exactly two fractional digits). */
function formatNoticeCreditCents(cents: number): string {
  const remainder = cents % 100;
  const dollars = (cents - remainder) / 100;
  return `$${dollars.toLocaleString("en-US")}.${String(remainder).padStart(2, "0")}`;
}

export function getModelCreditNotice(
  values: ModelCreditValues | null | undefined,
  accountId: string | null | undefined,
  modelId: string,
  label: string,
): ModelCreditNotice | null {
  // A stale SWR response from a previous signed-in account is not evidence
  // of this account's pricing. Do not guess from provider or display name.
  if (
    !accountId ||
    !values ||
    values.accountId !== accountId ||
    typeof values.planId !== "string" ||
    !values.byModel ||
    typeof values.byModel !== "object"
  ) {
    return null;
  }
  const multiplier = Object.hasOwn(values.byModel, modelId)
    ? values.byModel[modelId]
    : undefined;
  const credit = values.creditBalanceCents;
  if (
    typeof multiplier !== "number" ||
    !Number.isFinite(multiplier) ||
    multiplier < 0 ||
    !Number.isSafeInteger(credit) ||
    credit < 0 ||
    multiplier > 20
  ) {
    return null;
  }

  if (multiplier === 0) {
    return {
      accountId,
      planId: values.planId,
      modelId,
      multiplier,
      creditBalanceCents: credit,
      fingerprint: JSON.stringify([values.planId, multiplier]),
      title: `${label} · Free model usage`,
      description:
        "No model credit is charged for this model. Workspace and usage limits still apply.",
      short: "No model credit charged",
    };
  }
  const modelWorth = floorModelPriceUsageCents(credit, multiplier);
  if (modelWorth === null) return null;
  // Round down to avoid advertising more usage than the remaining balance buys.
  // A verified zero is zero, not an unknown or a positive sub-cent amount.
  const worth =
    modelWorth === 0 && credit > 0
      ? "less than $0.01"
      : formatNoticeCreditCents(modelWorth);
  const face = formatNoticeCreditCents(credit);
  const factor = `${multiplier}×`;
  const short = `Remaining ${face} credit → up to ${worth} model-price usage`;
  const debit = 1 / multiplier;
  if (!Number.isFinite(debit)) return null;
  const debitLabel = debit.toLocaleString("en-US", {
    maximumFractionDigits: 3,
  });
  const approximate = Number(debitLabel.replaceAll(",", "")) !== debit;
  const debitCopy = `${approximate ? "≈" : ""}${debitLabel}× credit debit`;

  return {
    accountId,
    planId: values.planId,
    modelId,
    multiplier,
    creditBalanceCents: credit,
    // Spending or topping up the shared balance must not re-toast. A
    // different plan or effective rate is a different notice.
    fingerprint: JSON.stringify([values.planId, multiplier]),
    title: `${label} · ${factor} model value`,
    description: `${short} · ${debitCopy}. Shared balance and usage limits still apply.`,
    short,
  };
}

/** An independently refreshed billing receipt cannot make an older model
 * balance estimate current. Keep a same-plan rate, but show a money quote
 * only when both receipts describe the same account, plan and spendable
 * balance. A known plan/account mismatch makes even the model rate stale.
 * No additional request or inferred tariff is needed. */
export function resolveModelCreditUsageDisplay(
  notice: ModelCreditNotice | null | undefined,
  billing:
    | {
        userId?: string;
        plan?: string;
        creditBalanceCents?: number;
      }
    | null
    | undefined,
  billingVerified = true,
): { showNotice: boolean; showQuote: boolean } {
  if (!notice) return { showNotice: false, showQuote: false };
  if (!billing)
    return {
      showNotice: billingVerified,
      showQuote: billingVerified && notice.multiplier === 0,
    };
  const plan = normalizePlanId(billing.plan);
  if (!plan || billing.userId !== notice.accountId || plan !== notice.planId)
    return { showNotice: false, showQuote: false };
  const balance = billing.creditBalanceCents;
  return {
    showNotice: true,
    showQuote:
      notice.multiplier === 0 ||
      (billingVerified &&
        typeof balance === "number" &&
        Number.isSafeInteger(balance) &&
        Math.max(0, balance) === notice.creditBalanceCents),
  };
}

type NoticeStorage = Pick<Storage, "getItem" | "setItem">;
const NOTICE_NAMESPACE = "entry:model-credit-notice:v1:";
const MAX_SEEN_MODELS = 100;

function storageKey(accountId: string): string {
  return NOTICE_NAMESPACE + encodeURIComponent(accountId);
}

function readSeen(storage: NoticeStorage | null, accountId: string) {
  try {
    const value: unknown = JSON.parse(
      storage?.getItem(storageKey(accountId)) ?? "[]",
    );
    if (!Array.isArray(value)) return new Map<string, string>();
    return new Map<string, string>(
      value
        .filter(
          (entry): entry is [string, string] =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "string",
        )
        .slice(-MAX_SEEN_MODELS),
    );
  } catch {
    return new Map<string, string>();
  }
}

function writeSeen(
  storage: NoticeStorage | null,
  accountId: string,
  seen: Map<string, string>,
) {
  try {
    storage?.setItem(
      storageKey(accountId),
      JSON.stringify([...seen].slice(-MAX_SEEN_MODELS)),
    );
  } catch {
    // Private mode, disabled storage and storage quota must never break model
    // selection. The mounted selector still deduplicates in memory.
  }
}

export function claimModelCreditNotice(
  notice: ModelCreditNotice,
  memory: Map<string, string>,
  storage: NoticeStorage | null,
  deliberate = false,
  observedChange = false,
): boolean {
  const key = JSON.stringify([notice.accountId, notice.modelId]);
  const seen = readSeen(storage, notice.accountId);
  const previous = seen.get(notice.modelId) ?? memory.get(key);
  // A normal preselected model should not interrupt initial page hydration.
  // Its first deliberate selection is eligible. Reductions/stretches and
  // previously observed rate changes must be disclosed on the active model.
  if (
    previous === undefined &&
    !deliberate &&
    !observedChange &&
    (notice.multiplier === 0 || notice.multiplier === 1)
  ) {
    return false;
  }
  if (previous === notice.fingerprint) {
    memory.set(key, notice.fingerprint);
    return false;
  }
  memory.delete(key);
  memory.set(key, notice.fingerprint);
  if (memory.size > MAX_SEEN_MODELS) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  seen.delete(notice.modelId);
  seen.set(notice.modelId, notice.fingerprint);
  writeSeen(storage, notice.accountId, seen);
  return true;
}

/** The fixed toast is shared by mounted selectors. Never dismiss another
 * selector's replacement toast from stale cleanup, or another account's
 * toast while observing a previous principal sign out. */
export function createModelCreditToastOwnership(dismiss: () => void) {
  let owner: { accountId: string; selector: symbol } | null = null;

  function dismissOwned(
    predicate: (current: NonNullable<typeof owner>) => boolean,
  ) {
    if (!owner || !predicate(owner)) return;
    owner = null;
    dismiss();
  }

  return {
    claim(accountId: string, selector: symbol) {
      owner = { accountId, selector };
    },
    accountTransition(previous: string | null, next: string | null) {
      if (previous && previous !== next) {
        dismissOwned((current) => current.accountId === previous);
      }
    },
    unmount(selector: symbol) {
      dismissOwned((current) => current.selector === selector);
    },
  };
}
