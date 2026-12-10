import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { GitHubHubEmpty } from "@/components/github/github-hub-empty";
import { getUserConnectedRepos } from "@/lib/github/connected-repos";
import { getServerSession } from "@/lib/session/get-server-session";

export const metadata: Metadata = {
  title: "GitHub | Entry",
  description:
    "Track pull requests, issues, commits, and branches for your connected GitHub repositories.",
};

export default async function GitHubIndexPage() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    redirect("/");
  }

  const connectedRepos = await getUserConnectedRepos(session.user.id);
  const primary = connectedRepos[0];
  if (primary) {
    redirect(
      `/github/${encodeURIComponent(primary.owner)}/${encodeURIComponent(primary.repo)}`,
    );
  }

  return <GitHubHubEmpty />;
}
