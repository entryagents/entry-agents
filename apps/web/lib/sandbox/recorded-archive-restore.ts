/** An explicitly recorded, still-restorable archive is not an optional
 * discovery hint. Losing it must not publish a clean workspace as restored. */
export const RECORDED_ARCHIVE_UNAVAILABLE =
  "Saved workspace could not be restored. Your backup reference was retained.";

export async function requireRecordedArchive<T>(
  operation: () => Promise<T>,
  succeeded: (result: T) => boolean,
): Promise<T> {
  try {
    const result = await operation();
    if (succeeded(result)) return result;
  } catch {
    // Provider errors can contain signed URLs and internal configuration.
    // Preserve the durable pointer without exposing those details.
  }
  throw new Error(RECORDED_ARCHIVE_UNAVAILABLE);
}
