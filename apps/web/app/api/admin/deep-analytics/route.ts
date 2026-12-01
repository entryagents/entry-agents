import { getAdminDeepAnalytics } from "@/lib/db/admin-deep-analytics";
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

  const analytics = await getAdminDeepAnalytics();
  return Response.json(analytics, {
    headers: { "Cache-Control": "no-store" },
  });
}
