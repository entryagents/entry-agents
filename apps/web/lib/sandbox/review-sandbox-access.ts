import { mintInstallationToken } from "@/lib/github/app";
import { verifyReviewRepoAccess } from "@/lib/github/review-repo-access";

/** A review workspace may never receive a user's broader OAuth credential,
 * even when the GitHub App installation has changed since the review began. */
export async function getReviewSandboxSetupToken(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
}): Promise<{ token: string; isInstallationToken: true }> {
  const access = await verifyReviewRepoAccess(params);
  if (!access)
    throw new Error(
      "Read-only review sandbox requires an authorized GitHub App installation.",
    );
  const minted = await mintInstallationToken({
    installationId: access.installationId,
    repositoryIds: [access.repositoryId],
    permissions: { contents: "read" },
  });
  return { token: minted.token, isInstallationToken: true };
}
