import { getAdminChatTranscriptMessages } from "@/lib/db/admin-user-deep-telemetry";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  context: { params: Promise<{ chatId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const admin = await isUserAdmin(session.user.id);
  if (!admin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const { chatId } = await context.params;
  if (!chatId || chatId.length > 128) {
    return Response.json({ error: "Invalid chatId" }, { status: 400 });
  }

  const messages = await getAdminChatTranscriptMessages(chatId);
  return Response.json(
    { chatId, messages },
    { headers: { "Cache-Control": "no-store" } },
  );
}
