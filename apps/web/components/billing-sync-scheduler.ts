/** Coalesce stream bursts and cross-tab notifications without losing the last update. */
export function createBillingSyncScheduler({
  intervalMs,
  now,
  setTimer,
  revalidate,
  broadcast,
}: {
  intervalMs: number;
  now: () => number;
  setTimer: (fn: () => void, delay: number) => void;
  revalidate: () => void;
  broadcast: () => void;
}): (notifyPeers: boolean) => void {
  let lastSyncAt = -Infinity;
  let scheduled = false;
  let pendingBroadcast = false;
  const flush = () => {
    scheduled = false;
    lastSyncAt = now();
    const notify = pendingBroadcast;
    pendingBroadcast = false;
    revalidate();
    if (notify) broadcast();
  };
  return (notifyPeers) => {
    pendingBroadcast ||= notifyPeers;
    if (scheduled) return;
    const delay = Math.max(0, intervalMs - (now() - lastSyncAt));
    if (delay === 0) flush();
    else {
      scheduled = true;
      setTimer(flush, delay);
    }
  };
}
