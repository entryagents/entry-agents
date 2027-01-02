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

/** No recorded pointer means a genuinely absent deterministic legacy object
 * is allowed. It does not mean a failed availability or restore operation is
 * evidence that no backup exists. Keep provider details out of user errors. */
export const DISCOVERED_ARCHIVE_UNVERIFIED =
  "Workspace backup could not be verified. No replacement workspace was published.";

export async function restoreDiscoveredArchive<T>(
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(DISCOVERED_ARCHIVE_UNVERIFIED);
  }
}
