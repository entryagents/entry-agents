/** Metadata alone never establishes a live connection. Only an exact
 * provider probe or committed explicit creation proves its generation. */
export type BoxdConnectionReceipt = {
  sessionId: string;
  lifecycleVersion: number;
};

export function bindBoxdConnectionReceipt(
  receipt: BoxdConnectionReceipt | null,
  sessionId: string,
  version: number,
): BoxdConnectionReceipt | null {
  if (
    !receipt ||
    receipt.sessionId !== sessionId ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    receipt.lifecycleVersion !== version
  )
    return null;
  return { sessionId, lifecycleVersion: version };
}

export function retainBoxdOnMetadataNoSandbox(
  data: { boxdReferenceRetained?: boolean },
  localHasReference: boolean,
): boolean {
  return (
    data.boxdReferenceRetained === true ||
    (data.boxdReferenceRetained === undefined && localHasReference)
  );
}

/** A status probe must not interfere with an operation that owns the VM. */
export function boxdProbeBlocked(record: {
  status?: string | null;
  lifecycleState?: string | null;
  lifecycleRunId?: string | null;
  sandboxProvisioningRunId?: string | null;
  activeSandboxCommand?: unknown;
}): boolean {
  return (
    record.status === "archived" ||
    [
      "archived",
      "hibernating",
      "migrating",
      "provisioning",
      "restoring",
    ].includes(record.lifecycleState ?? "") ||
    Boolean(
      record.lifecycleRunId?.startsWith("verified-cleanup:") ||
      record.sandboxProvisioningRunId ||
      record.activeSandboxCommand,
    )
  );
}
