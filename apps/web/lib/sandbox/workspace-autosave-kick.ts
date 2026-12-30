import "server-only";
import { startWorkspaceCheckpoint } from "@/lib/release-admission/start";
import { workspaceAutosaveWorkflow } from "@/app/workflows/workspace-autosave";
export async function queueWorkspaceCheckpoint(sessionId: string) {
  try {
    await startWorkspaceCheckpoint(workspaceAutosaveWorkflow, [
      sessionId,
      Date.now(),
    ]);
  } catch {
    console.warn(
      "[workspace-autosave] Unable to queue durable checkpoint; workspace retained",
    );
  }
}
