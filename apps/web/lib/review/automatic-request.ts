import { createHash } from "node:crypto";

/** Captured only from a signature-verified, permission-gated webhook. */
export type AutomaticReviewRequest = {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
  prTitle?: string | null;
  prUrl?: string | null;
  headBranch?: string | null;
  baseBranch?: string | null;
  triggerType: "pr_opened" | "pr_synchronize";
  configId: string | null;
  actorLogin: string;
  installationId: number;
};

export type AutomaticReviewScope = Pick<
  AutomaticReviewRequest,
  "userId" | "repoOwner" | "repoName" | "prNumber"
>;

export const automaticScopeKey = (scope: AutomaticReviewScope) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        scope.userId,
        scope.repoOwner.toLowerCase(),
        scope.repoName.toLowerCase(),
        scope.prNumber,
      ]),
    )
    .digest("hex");

export const automaticRequestId = (
  scope: AutomaticReviewScope & { headSha: string },
) =>
  "auto_review_" +
  createHash("sha256")
    .update(
      JSON.stringify([automaticScopeKey(scope), scope.headSha.toLowerCase()]),
    )
    .digest("hex");

/** Exact server-generated marker for a staged automatic review which never crossed the start boundary. */
export const AUTOMATIC_REVIEW_BILLING_RETRY_REASON =
  "Plan verification was temporarily unavailable before workflow start. No inference was started; automatic review remains pending.";

/** A stale claim is not a paid attempt until it crosses the irreversible start marker. */
export const AUTOMATIC_REVIEW_STALE_RETRY_REASON =
  "Stale automatic review claim recovered before workflow start. No inference was started; automatic review remains pending.";

export const AUTOMATIC_REVIEW_STATES = [
  "pending",
  "claimed",
  "starting",
  "consumed",
  "discarded",
] as const;
