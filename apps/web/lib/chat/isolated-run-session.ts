import type { Session } from "@/lib/db/schema";

export function isIsolatedRunSession(
  session: Pick<Session, "kind" | "readOnlyGithub">,
): boolean {
  return (
    session.kind === "pr_review" ||
    session.kind === "automation" ||
    session.readOnlyGithub === true
  );
}
