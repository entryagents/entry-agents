/**
 * A passive refresh may detach local SSE readers; it must never cancel server
 * execution. Ignore a stale snapshot if a new turn started while the GET was
 * in flight. This helper deliberately has no remote-stop dependency.
 */
export async function reconcilePassiveSnapshot<T>(options: {
  snapshot: { isStreaming?: boolean; status?: string; messages?: T[] };
  observedRun: string | null;
  currentRun: () => string | null;
  hasActiveSend: () => boolean;
  hasLocalStream: () => boolean;
  detachLocalStream: () => Promise<void>;
  mergeMessages: (messages: T[]) => void;
  onSettled: (status?: string) => void;
}) {
  const current = () =>
    options.currentRun() === options.observedRun && !options.hasActiveSend();
  if (!current()) return false;
  // The SDK maintains a separate activeResponse during a resume. Setting its
  // public messages array while that reader is active does not replace the
  // response state; the next chunk can overwrite the injected checkpoint.
  // Live snapshot catch-up belongs to the serialized reconnect path.
  if (options.snapshot.isStreaming && options.hasLocalStream()) return false;
  if (!options.snapshot.isStreaming && options.hasLocalStream()) {
    await options.detachLocalStream();
    if (!current()) return false;
  }
  if (Array.isArray(options.snapshot.messages)) {
    options.mergeMessages(options.snapshot.messages);
  }
  if (!options.snapshot.isStreaming) options.onSettled(options.snapshot.status);
  return true;
}
