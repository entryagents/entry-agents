import { sleep } from "workflow";
async function saveStep(
  sessionId: string,
  requestedAt: number,
): Promise<"saved" | "busy" | "unavailable"> {
  "use step";
  const { getSessionById } = await import("@/lib/db/sessions");
  const current = await getSessionById(sessionId);
  if (
    !current ||
    current.status === "archived" ||
    current.sandboxState?.type !== "boxd"
  )
    return "unavailable";
  if (
    current.snapshotCreatedAt &&
    current.snapshotCreatedAt.getTime() >= requestedAt
  )
    return "saved";
  const { checkpointBoxdWorkspace } =
    await import("@/lib/sandbox/workspace-autosave");
  return checkpointBoxdWorkspace(sessionId);
}
export async function workspaceAutosaveWorkflow(
  sessionId: string,
  requestedAt: number,
) {
  "use workflow";
  // Coalesce bursts of manual edits. Other concurrent checkpoints use the same
  // row lock and a later verified pointer satisfies earlier queued work.
  await sleep(new Date(requestedAt + 15_000));
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await saveStep(sessionId, requestedAt);
    if (result !== "busy") return result;
    await sleep("30s");
  }
  return "busy";
}
