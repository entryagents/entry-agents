import { getAdminSystemsTelemetry } from "@/lib/db/admin-systems-telemetry";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const admin = await isUserAdmin(session.user.id);
  if (!admin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const telemetry = await getAdminSystemsTelemetry();
  return Response.json(telemetry, {
    headers: { "Cache-Control": "no-store" },
  });
}
