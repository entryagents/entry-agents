import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { GitHubRepoHubClient } from "@/components/github/github-repo-hub-client";
import { getUserConnectedRepos } from "@/lib/github/connected-repos";
import { getServerSession } from "@/lib/session/get-server-session";

type RepoHubPageProps = {
  params: Promise<{ owner: string; repo: string }>;
};

export async function generateMetadata({
  params,
}: RepoHubPageProps): Promise<Metadata> {
  const { owner, repo } = await params;
  return {
    title: `${owner}/${repo} · GitHub | Entry`,
    description: `Pull requests, issues, commits, and branches for ${owner}/${repo}.`,
  };
}

export default async function GitHubRepoPage({ params }: RepoHubPageProps) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    redirect("/");
  }

  const [{ owner, repo }, connectedRepos] = await Promise.all([
    params,
    getUserConnectedRepos(session.user.id),
  ]);

  return (
    <GitHubRepoHubClient
      owner={decodeURIComponent(owner)}
      repo={decodeURIComponent(repo)}
      initialConnectedRepos={connectedRepos}
    />
  );
}
