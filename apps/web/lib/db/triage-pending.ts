import { and, desc, eq, ne, sql } from "drizzle-orm";
import { db } from "./client";
import { chatMessages, chats, sessions } from "./schema";

// Start with the user's 20 chats (including those without an assistant reply).
// Select the latest reply BEFORE filtering parts. Otherwise an already answered
// approval in an earlier message could reappear.
export function pendingTriageRows(userId: string) {
  const recent = db
    .select({
      chatId: chats.id,
      updatedAt: chats.updatedAt,
      sessionId: chats.sessionId,
      sessionTitle: sessions.title,
    })
    .from(chats)
    .innerJoin(sessions, eq(chats.sessionId, sessions.id))
    .where(and(eq(sessions.userId, userId), ne(sessions.status, "archived")))
    .orderBy(desc(chats.updatedAt), desc(chats.id))
    .limit(20)
    .as("recent");

  const latest = db
    .select({
      messageId: chatMessages.id,
      parts: chatMessages.parts,
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.chatId, recent.chatId),
        eq(chatMessages.role, "assistant"),
      ),
    )
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
    .limit(1)
    .as("latest");

  // Keep the route's original array-only semantics. Let the shared TS
  // extractor validate the candidates and construct the response. Require
  // object/string shapes and preserve top-level order with ordinality:
  // lax JSONPath can unwrap nested malformed arrays, and the SDK tool
  // predicate expects a string type.
  return db
    .select({
      chatId: recent.chatId,
      sessionId: recent.sessionId,
      sessionTitle: recent.sessionTitle,
      messageId: latest.messageId,
      parts: sql<unknown>`coalesce((
          select jsonb_agg(candidate.part order by candidate.position)
          from jsonb_array_elements(
            case when jsonb_typeof(${latest.parts}) = 'array'
              then ${latest.parts} else '[]'::jsonb end
          ) with ordinality as candidate(part, position)
          where jsonb_typeof(candidate.part) = 'object'
            and jsonb_typeof(candidate.part->'type') = 'string'
            and jsonb_typeof(candidate.part->'state') = 'string'
            and (candidate.part->>'state' = 'approval-requested'
              or (candidate.part->>'type' = 'tool-ask_user_question'
                and candidate.part->>'state' = 'input-available'))
        ), '[]'::jsonb)`,
    })
    .from(recent)
    .innerJoinLateral(latest, sql`true`)
    .orderBy(desc(recent.updatedAt), desc(recent.chatId));
}
