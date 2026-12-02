import { redirect } from "next/navigation";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";
import { AdminSubNav } from "../admin-sub-nav";
import { SandboxCostsClient } from "./sandbox-costs-client";

export const dynamic = "force-dynamic";

export default async function AdminSandboxesPage() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    redirect("/login");
  }
  const admin = await isUserAdmin(session.user.id).catch(() => false);
  if (!admin) {
    redirect("/settings");
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-xl font-medium tracking-tight text-foreground">
          Sandboxes and snapshot costs
        </h1>
        <p className="text-sm text-muted-foreground">
          Live Boxd compute burn, snapshot storage, per-user caps, and 14-day
          retention cleanup.
        </p>
      </div>
      <AdminSubNav />
      <SandboxCostsClient />
    </div>
  );
}
