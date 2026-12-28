import { NextResponse } from "next/server";
import type { WebAgentUIMessage } from "@/app/types";
import { pendingTriageRows } from "@/lib/db/triage-pending";
import { getServerSession } from "@/lib/session/get-server-session";
import {
  extractTriagePromptsFromMessages,
  type TriagePrompt,
} from "@/lib/triage/deck";

export async function GET() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const rows = await pendingTriageRows(session.user.id);
  const prompts: TriagePrompt[] = [];
  for (const row of rows) {
    if (!Array.isArray(row.parts) || row.parts.length === 0) continue;
    const msg: WebAgentUIMessage = {
      id: row.messageId,
      role: "assistant",
      parts: row.parts as WebAgentUIMessage["parts"],
    };
    prompts.push(
      ...extractTriagePromptsFromMessages([msg], {
        sessionId: row.sessionId,
        chatId: row.chatId,
        sessionTitle: row.sessionTitle,
      }),
    );
  }

  return NextResponse.json({ prompts });
}
