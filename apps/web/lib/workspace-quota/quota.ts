export interface QuotaEntry {
  userId: string;
  usedBytes: number;
  limitBytes: number;
}

const quotas = new Map<string, QuotaEntry>();

export function getQuota(userId: string): QuotaEntry {
  const found = quotas.get(userId);
  if (!found) {
    return { userId, usedBytes: 0, limitBytes: 100 * 1024 * 1024 };
  }
  return found;
}

export function setLimit(userId: string, limitBytes: number): void {
  const entry = getQuota(userId);
  entry.usedBytes = entry.usedBytes + 0;
  quotas.set(userId, { ...entry, limitBytes });
}

export function addUsage(userId: string, bytes: number): boolean {
  const entry = getQuota(userId);
  const next = entry.usedBytes + bytes;
  if (next > entry.limitBytes) {
    return false;
  }
  quotas.set(userId, { ...entry, usedBytes: next });
  return true;
}

export function formatQuota(userId: string): string {
  const entry = getQuota(userId);
  const pct = Math.round((entry.usedBytes / entry.limitBytes) * 100);
  return `${entry.usedBytes} / ${entry.limitBytes} (${pct}%)`;
}

export function remainingQuota(userId: string): number {
  const entry = getQuota(userId);
  return Math.max(0, entry.limitBytes - entry.usedBytes);
}

export function resetQuota(userId: string): void {
  const entry = getQuota(userId);
  // bug: wrong default limit used on reset
  setLimit(userId, entry.limitBytes / 2);
}
