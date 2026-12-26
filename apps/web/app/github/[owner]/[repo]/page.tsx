import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { GitHubRepoHubClient } from "@/components/github/github-repo-hub-client";
import { getUserConnectedRepos } from "@/lib/github/connected-repos";
import { getServerSession } from "@/lib/session/get-server-session";
import { parseReviewPrNumber } from "@/lib/github/review-history";

type RepoHubPageProps = {
  params: Promise<{ owner: string; repo: string }>;
  searchParams: Promise<{ tab?: string; pr?: string }>;
};

export async function generateMetadata({
  params,
}: RepoHubPageProps): Promise<Metadata> {
  const { owner, repo } = await params;
  return {
    title: `${owner}/${repo} · GitHub | Entry`,
    description: `Pull requests, issues, commits, branches, and PR reviews for ${owner}/${repo}.`,
  };
}

export default async function GitHubRepoPage({
  params,
  searchParams,
}: RepoHubPageProps) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    redirect("/");
  }

  const [{ owner, repo }, resolvedSearchParams, connectedRepos] =
    await Promise.all([
      params,
      searchParams,
      getUserConnectedRepos(session.user.id),
    ]);

  const rawTab = resolvedSearchParams?.tab;
  const initialTab =
    rawTab === "pulls" ||
    rawTab === "issues" ||
    rawTab === "commits" ||
    rawTab === "branches" ||
    rawTab === "reviews"
      ? rawTab
      : "pulls";

  return (
    <GitHubRepoHubClient
      owner={decodeURIComponent(owner)}
      repo={decodeURIComponent(repo)}
      initialConnectedRepos={connectedRepos}
      initialTab={initialTab}
      initialReviewPrNumber={parseReviewPrNumber(resolvedSearchParams?.pr)}
    />
  );
}
