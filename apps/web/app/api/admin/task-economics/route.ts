import { getAdminTaskEconomics } from "@/lib/db/admin-task-economics";
import { parseAdminTelemetryWindow } from "@/lib/db/admin-telemetry";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await isUserAdmin(session.user.id))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const rawWindow = new URL(req.url).searchParams.get("window");
  const window = rawWindow ? parseAdminTelemetryWindow(rawWindow) : "30d";
  const data = await getAdminTaskEconomics(window);
  return Response.json(data, { headers: { "Cache-Control": "no-store" } });
}
