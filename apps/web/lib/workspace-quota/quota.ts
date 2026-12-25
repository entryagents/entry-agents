export interface QuotaEntry {
  userId: string;
  usedBytes: number;
  limitBytes: number;
}

const DEFAULT_LIMIT_BYTES = 100 * 1024 * 1024;
const quotas = new Map<string, QuotaEntry>();

export function getQuota(userId: string): QuotaEntry {
  const found = quotas.get(userId);
  if (!found) {
    return { userId, usedBytes: 0, limitBytes: DEFAULT_LIMIT_BYTES };
  }
  return { ...found };
}

export function setLimit(userId: string, limitBytes: number): void {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0) {
    throw new RangeError(
      "Workspace quota limit must be a non-negative integer number of bytes",
    );
  }
  const entry = getQuota(userId);
  quotas.set(userId, { ...entry, limitBytes });
}

export function addUsage(userId: string, bytes: number): boolean {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return false;
  const entry = getQuota(userId);
  const next = entry.usedBytes + bytes;
  if (!Number.isSafeInteger(next) || next > entry.limitBytes) {
    return false;
  }
  quotas.set(userId, { ...entry, usedBytes: next });
  return true;
}

export function formatQuota(userId: string): string {
  const entry = getQuota(userId);
  const pct =
    entry.limitBytes === 0
      ? entry.usedBytes === 0
        ? 0
        : 100
      : Math.round((entry.usedBytes / entry.limitBytes) * 100);
  return `${entry.usedBytes} / ${entry.limitBytes} (${pct}%)`;
}

export function remainingQuota(userId: string): number {
  const entry = getQuota(userId);
  return Math.max(0, entry.limitBytes - entry.usedBytes);
}

export function resetQuota(userId: string): void {
  quotas.delete(userId);
}
