/**
 * Route prefetch is optional. On weak or unknown connections it can compete
 * with the chat transcript, stream and account checks for bandwidth. Do not
 * substitute this check for an actual user-initiated navigation.
 */
export function canSpeculativelyPrefetch(): boolean {
  if (typeof navigator === "undefined" || !navigator.onLine) return false;
  // Network Information is unavailable on several browsers. Unknown is not
  // evidence that spare bandwidth exists. Read on each intent, not once per
  // mount, so moving between Wi-Fi and mobile data takes effect immediately.
  const connection = (
    navigator as Navigator & {
      connection?: {
        effectiveType?: string;
        saveData?: boolean;
        downlink?: number;
        rtt?: number;
      };
    }
  ).connection;
  return Boolean(
    connection &&
    connection.effectiveType === "4g" &&
    connection.saveData === false &&
    typeof connection.downlink === "number" &&
    connection.downlink >= 1.5 &&
    typeof connection.rtt === "number" &&
    connection.rtt <= 250,
  );
}

export function prefetchOnFastConnection(
  router: { prefetch(href: string): void },
  href: string,
): boolean {
  if (!canSpeculativelyPrefetch()) return false;
  router.prefetch(href);
  return true;
}
