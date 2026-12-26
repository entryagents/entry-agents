import { waitWithinDeadline } from "./monitor-deadline";
import { STREAM_METADATA_UNCONFIRMED } from "./friendly-error";

// After the UI iterator has closed, the SDK's result metadata should settle
// promptly: AI SDK 6.0.194 resolves these promises in the result transform's
// flush before its onFinish callbacks and UI-stream EOF. Ten seconds gives
// scheduling slack without leaving an already-ended step stuck indefinitely.
export const STREAM_METADATA_SETTLEMENT_DEADLINE_MS = 10_000;

export class StreamMetadataUnconfirmedError extends Error {
  constructor() {
    super(STREAM_METADATA_UNCONFIRMED);
    this.name = "StreamMetadataUnconfirmedError";
  }
}

/**
 * Only bounds the wait for already-ended stream metadata. Promise.all attaches
 * a rejection handler to every input; waitWithinDeadline observes late
 * failures. Missing metadata is not proof of success, usage or replay safety.
 */
export async function settleStreamMetadata<T extends readonly unknown[]>(
  entries: () => T,
  timeoutMs = STREAM_METADATA_SETTLEMENT_DEADLINE_MS,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await waitWithinDeadline(
    () => Promise.all(entries()),
    timeoutMs,
  );
  if (settled === undefined) throw new StreamMetadataUnconfirmedError();
  return settled;
}
