import { getServerSession } from "@/lib/session/get-server-session";
import { getMonthlyCreditReport } from "@/lib/billing/monthly-report";

export async function GET() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  const report = await getMonthlyCreditReport(session.user.id);
  return Response.json(report, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
