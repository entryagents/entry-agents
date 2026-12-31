/**
 * Dormant first-run seam for the future coordinated direct-ingress producer.
 * There is no environment switch and no caller supplies this marker yet. A
 * positive result must eventually be backed by the exact attempt/reservation,
 * materialization and admission transaction, not by client-supplied options.
 */
export async function verifyStagedStartupPreflightGateStep(_input: {
  userId: string;
  sessionId: string;
  chatId: string;
  workflowRunId: string;
  userMessageId: string;
}): Promise<boolean> {
  "use step";
  return false;
}
