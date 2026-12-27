// A shared client-side boundary for the normal session history. API queries
// already apply this scope; re-check cached/optimistic rows before presenting
// them, because SWR's shared list may outlive an earlier response.
export function filterInteractiveHistory<
  T extends { kind?: string; status: string; id: string },
>(sessions: readonly T[], status: "all" | "active" | "archived" = "all"): T[] {
  return sessions.filter(
    (session) =>
      session.kind === "interactive" &&
      !session.id.startsWith("desktop-") &&
      (status === "all" ||
        (status === "active"
          ? session.status !== "archived"
          : session.status === "archived")),
  );
}
