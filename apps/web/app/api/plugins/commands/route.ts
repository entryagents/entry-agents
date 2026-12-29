import { getEnabledPluginSlashCommands } from "@/lib/db/plugins";
import { getServerSession } from "@/lib/session/get-server-session";

export async function GET() {
  const session = await getServerSession();
  if (!session?.user) {
    return Response.json(
      { error: "Not authenticated" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const commands = await getEnabledPluginSlashCommands(session.user.id);
  return Response.json(
    { userId: session.user.id, commands },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
