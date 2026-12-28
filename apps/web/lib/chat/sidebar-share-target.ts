/** The current route's actual chat/session pair, not an optimistic navigation. */
export type SidebarShareRoute =
  | { sessionId: string; chatId: string }
  | "unresolved"
  | null;

export function resolveSidebarShareChatId(
  session: { id: string; latestChatId: string | null },
  route: SidebarShareRoute,
): string | null {
  // An older child chat may not appear in the session summary. Until its
  // server-resolved identity reaches the sidebar, do not guess the latest
  // chat and accidentally offer to publish the wrong conversation.
  if (route === "unresolved") return null;
  return route?.sessionId === session.id ? route.chatId : session.latestChatId;
}
