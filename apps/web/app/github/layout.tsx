import { redirect } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { getLastRepoByUserId } from "@/lib/db/last-repo";
import {
  getArchivedSessionCountByUserId,
  getSessionsWithUnreadByUserId,
} from "@/lib/db/sessions";
import { getServerSession } from "@/lib/session/get-server-session";
import { SessionsRouteShell } from "../sessions/sessions-route-shell";
import ChatsIndexLoading from "../chats/loading";

type GitHubLayoutProps = {
  children: ReactNode;
};

async function GitHubLayoutContent({ children }: GitHubLayoutProps) {
  const session = await getServerSession();
  if (!session?.user) {
    redirect("/");
  }

  const [lastRepo, sessions, archivedCount] = await Promise.all([
    getLastRepoByUserId(session.user.id),
    getSessionsWithUnreadByUserId(session.user.id, {
      status: "active",
      excludeDesktop: true,
      includeAllKinds: true,
    }),
    getArchivedSessionCountByUserId(session.user.id, {
      includeAllKinds: true,
      excludeDesktop: true,
    }),
  ]);

  return (
    <SessionsRouteShell
      currentUser={session.user}
      initialSessionsData={{ sessions, archivedCount }}
      lastRepo={lastRepo}
    >
      {children}
    </SessionsRouteShell>
  );
}

export default function GitHubLayout({ children }: GitHubLayoutProps) {
  return (
    <Suspense fallback={<ChatsIndexLoading />}>
      <GitHubLayoutContent>{children}</GitHubLayoutContent>
    </Suspense>
  );
}
