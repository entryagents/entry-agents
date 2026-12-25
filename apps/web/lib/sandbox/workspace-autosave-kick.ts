import "server-only";
import { start } from "workflow/api";
import { workspaceAutosaveWorkflow } from "@/app/workflows/workspace-autosave";
export async function queueWorkspaceCheckpoint(sessionId: string) {
  try {
    await start(workspaceAutosaveWorkflow, [sessionId, Date.now()]);
  } catch {
    console.warn(
      "[workspace-autosave] Unable to queue durable checkpoint; workspace retained",
    );
  }
}
