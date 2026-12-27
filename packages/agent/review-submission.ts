import { z } from "zod";

export const REVIEW_SUBMISSION_TOOL = "submit_pr_review" as const;
export const REVIEW_SUBMISSION_RECEIPT =
  "entry-pr-review-submission-v1" as const;

const privateContent =
  /<!--|<\/?(?:think|thinking|analysis|reasoning|scratchpad)(?:\s[^>]*)?>|(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[a-z0-9_-]{16,}|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\bBearer\s+[a-z0-9._~-]{24,}/i;

export function containsPrivateReviewOutput(text: string): boolean {
  return privateContent.test(text);
}

const publicField = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (value) => Boolean(value.trim()) && !containsPrivateReviewOutput(value),
      "Expected a nonempty public review field without private markers.",
    );

const finding = z.strictObject({
  severity: z.enum(["critical", "high", "medium", "low", "nit"]),
  title: publicField(180),
  description: publicField(1000),
  file: publicField(260).optional(),
  line: z.number().int().positive().optional(),
  suggestion: publicField(800).optional(),
});

/** The typed submission is stricter than the legacy JSON parser: coverage and
 * confidence are mandatory, the shape is exact, and private fields are refused. */
export const reviewSubmissionSchema = z
  .strictObject({
    verdict: z.enum(["approve", "comment", "request_changes"]),
    confidence: z.number().int().min(0).max(5),
    coverage: z.enum(["complete", "partial", "unverified"]),
    summary: publicField(3500),
    findings: z.array(finding).max(30),
  })
  .refine(
    (value) =>
      value.findings.every(
        (item) => item.line === undefined || item.file !== undefined,
      ) &&
      !(value.verdict === "request_changes" && value.findings.length === 0) &&
      !(
        value.verdict === "approve" &&
        (value.coverage !== "complete" ||
          value.findings.some(
            (item) => item.severity === "critical" || item.severity === "high",
          ))
      ),
    "The review verdict, coverage, and findings are inconsistent.",
  );

export type ReviewSubmission = z.infer<typeof reviewSubmissionSchema>;
export type ReviewSubmissionAttestation = {
  toolCallId: string;
  payload: ReviewSubmission;
};

const receiptSchema = z.strictObject({
  ok: z.literal(true),
  kind: z.literal(REVIEW_SUBMISSION_RECEIPT),
  payload: reviewSubmissionSchema,
});

export function validateReviewSubmission(
  value: unknown,
): ReviewSubmission | null {
  const result = reviewSubmissionSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function readReviewSubmissionReceipt(
  value: unknown,
): ReviewSubmission | null {
  const result = receiptSchema.safeParse(value);
  return result.success ? result.data.payload : null;
}
