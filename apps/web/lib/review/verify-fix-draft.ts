import { getPrReviewRunById } from "@/lib/db/automations";
import {
  resolveReviewFixPullRequest,
  verifyReviewRepoAccess,
} from "@/lib/github/review-repo-access";
import {
  buildFixPrompt,
  selectReviewFixFindings,
  type ReviewFixDraft,
  type ReviewFixSelection,
} from "./fix-draft";

type FixDraftResult =
  | { ok: true; draft: ReviewFixDraft }
  | { ok: false; status: 403 | 404 | 409; error: string };

/** Read-only safety preflight, repeated on draft confirmation and Send. */
export async function verifyReviewFixDraft(
  userId: string,
  selection: ReviewFixSelection,
): Promise<FixDraftResult> {
  const run = await getPrReviewRunById(selection.runId);
  if (!run || run.userId !== userId || run.chatId !== selection.chatId) {
    return { ok: false, status: 404, error: "Review not found in this chat." };
  }
  const findings = selectReviewFixFindings(run, selection);
  if (!findings?.length) {
    return {
      ok: false,
      status: 409,
      error:
        "This review is not complete, has no findings, or the selected finding/revision is no longer valid.",
    };
  }
  const repo = { userId, repoOwner: run.repoOwner, repoName: run.repoName };
  const access = await verifyReviewRepoAccess(repo);
  if (!access)
    return {
      ok: false,
      status: 403,
      error:
        "Repository write access and Entry GitHub App installation are required.",
    };
  const actual = await resolveReviewFixPullRequest(
    { ...repo, prNumber: run.prNumber },
    access,
  );
  if (!actual || actual.sha !== run.headSha) {
    return {
      ok: false,
      status: 409,
      error:
        "The PR is closed, unavailable, or its head has changed. Review the latest commit before fixing.",
    };
  }
  if (
    !actual.branch ||
    actual.repoOwner.toLowerCase() !== run.repoOwner.toLowerCase() ||
    actual.repoName.toLowerCase() !== run.repoName.toLowerCase()
  ) {
    return {
      ok: false,
      status: 409,
      error:
        "This PR branch is in a different or unavailable repository. Open the correct fork explicitly before making changes.",
    };
  }
  const scope = {
    selection: { ...selection, expectedHeadSha: run.headSha },
    repoOwner: run.repoOwner,
    repoName: run.repoName,
    branch: actual.branch,
    prNumber: run.prNumber,
    findings,
  };
  return { ok: true, draft: { ...scope, prompt: buildFixPrompt(scope) } };
}
