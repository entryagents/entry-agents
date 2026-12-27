import { containsPrivateOutput } from "../review/publishable-output";

type WorkflowStatus = "completed" | "failed" | "aborted";
type AutomationOutcome = {
  status: "succeeded" | "failed" | "cancelled";
  summary: string | null;
  errorMessage: string | null;
};

/**
 * The final response stays ordinary user-readable Markdown, but the first
 * non-empty line is a typed outcome. A tool-free turn ending is not proof
 * that the task succeeded. The model must explicitly report the outcome;
 * partial/unverified outcomes are failures for the existing run-status UI.
 */
export function classifyAutomationOutcome(
  workflowStatus: WorkflowStatus,
  terminalText: string,
  runtimeError?: string,
  automationReportedFailure = false,
): AutomationOutcome {
  // A committed, explicitly reported failure may preserve its own valid
  // Partial/Blocked summary; runtime failures/cancellation still dominate.
  // Re-parse the terminal contract rather than trusting the flag as a receipt.
  if (
    workflowStatus === "failed" &&
    automationReportedFailure &&
    runtimeError === undefined
  ) {
    const reported = classifyAutomationOutcome("completed", terminalText);
    if (reported.status === "failed" && reported.summary !== null)
      return reported;
  }
  if (workflowStatus !== "completed") {
    return {
      status: workflowStatus === "aborted" ? "cancelled" : "failed",
      summary: null,
      errorMessage:
        runtimeError ??
        (workflowStatus === "failed" ? "Automation execution failed." : null),
    };
  }

  const text = terminalText.trim();
  const [heading = "", ...rest] = text.split(/\r?\n/);
  const headingText = heading
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\*\*(.*?)\*\*$/, "$1");
  const outcome = /^(?:Outcome:\s*)?(Completed|No changes|Partial|Blocked)$/i
    .exec(headingText)?.[1]
    ?.toLowerCase();
  const body = rest.join("\n").trim();
  const duplicateOutcome = rest.some((line) =>
    /^(?:#{1,6}\s+)?(?:\*\*)?(?:Outcome:\s*)?(?:Completed|No changes|Partial|Blocked)(?:\*\*)?\s*$/i.test(
      line.trim(),
    ),
  );
  if (!outcome || !body || duplicateOutcome || containsPrivateOutput(text)) {
    return {
      status: "failed",
      summary: null,
      errorMessage:
        "No valid automation outcome was reported. Open the run chat for details.",
    };
  }

  const summary = text.slice(0, 1200);
  if (outcome === "completed" || outcome === "no changes") {
    return { status: "succeeded", summary, errorMessage: null };
  }
  return {
    status: "failed",
    summary,
    errorMessage:
      outcome === "partial"
        ? ("Partial: " + body).slice(0, 1200)
        : ("Blocked: " + body).slice(0, 1200),
  };
}
