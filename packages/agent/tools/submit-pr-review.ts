import { tool } from "ai";
import {
  REVIEW_SUBMISSION_RECEIPT,
  reviewSubmissionSchema,
  validateReviewSubmission,
  type ReviewSubmissionAttestation,
} from "../review-submission";

/** Pure terminal handoff. This does not publish, modify a repository, or
 * bypass the server's independent evidence and stream-ownership gates. */
export function createSubmitPrReviewTool(
  onSubmitted?: (attestation: ReviewSubmissionAttestation) => void,
) {
  return tool({
    description:
      "Submit the final public PR review after investigation. Call this alone, once, as the terminal action. The backend verifies coverage and decides whether to publish; this tool never posts to GitHub. No thinking, secrets, or raw tool output in any field.",
    inputSchema: reviewSubmissionSchema,
    execute: (input, { toolCallId }) => {
      const payload = validateReviewSubmission(input);
      if (!payload || !onSubmitted || !toolCallId)
        return {
          ok: false as const,
          error: "Invalid or unscoped public review submission.",
        };
      // Only locally executed server code can attest this receipt. A provider
      // may represent a tool as provider-executed; that cannot call this hook.
      onSubmitted({ toolCallId, payload });
      return { ok: true as const, kind: REVIEW_SUBMISSION_RECEIPT, payload };
    },
  });
}
export const submitPrReviewTool = createSubmitPrReviewTool();
