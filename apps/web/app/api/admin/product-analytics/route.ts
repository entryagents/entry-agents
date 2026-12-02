import { getAdminProductAnalytics } from "@/lib/db/admin-product-analytics";
import { parseAdminTelemetryWindow } from "@/lib/db/admin-telemetry";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const admin = await isUserAdmin(session.user.id);
  if (!admin) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const url = new URL(req.url);
  const rawWindow = url.searchParams.get("window");
  const window = rawWindow ? parseAdminTelemetryWindow(rawWindow) : "30d";
  const payload = await getAdminProductAnalytics(window);
  return Response.json(payload, {
    headers: { "Cache-Control": "no-store" },
  });
}
