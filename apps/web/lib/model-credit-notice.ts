import { formatUsdCents } from "@/lib/format-usd";

/** Account-specific, authoritative model credit values from /api/models.
 * These are not independent model wallets or current credit balances. */
export interface ModelCreditValues {
  accountId: string;
  planId: string;
  creditGrantCents: number;
  dealsUpdatedAt: string;
  byModel: Record<string, number>;
}

export interface ModelCreditNotice {
  accountId: string;
  planId: string;
  modelId: string;
  multiplier: number;
  fingerprint: string;
  title: string;
  description: string;
  short: string;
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
  const credit = values.creditGrantCents;
  if (
    typeof multiplier !== "number" ||
    !Number.isFinite(multiplier) ||
    multiplier < 0 ||
    !Number.isSafeInteger(credit) ||
    credit <= 0 ||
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
      fingerprint: JSON.stringify([values.planId, credit, multiplier]),
      title: `${label} · Free model usage`,
      description:
        "No model credit is charged for this model. Workspace and usage limits still apply.",
      short: "No model credit charged",
    };
  }
  const modelWorth = credit * multiplier;
  if (!Number.isFinite(modelWorth) || modelWorth < 0) return null;
  // Round down to avoid advertising more usage than the full grant buys.
  const worth =
    modelWorth < 1 ? "less than $0.01" : formatUsdCents(Math.floor(modelWorth));
  const face = formatUsdCents(credit);
  const factor = `${multiplier}×`;
  const short = `Full ${face} plan credit buys up to ${worth} model-price usage`;
  const debit = 1 / multiplier;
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
    // Unrelated models' edits should not re-toast this model. A different
    // plan or effective credit value is a different notice.
    fingerprint: JSON.stringify([values.planId, credit, multiplier]),
    title: `${label} · ${factor} model value`,
    description: `${short} · ${debitCopy}. Shared balance and usage limits still apply.`,
    short,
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
