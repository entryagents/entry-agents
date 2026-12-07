import { redirect } from "next/navigation";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";
import { ModelDealsAdminClient } from "./model-deals-admin-client";

export const dynamic = "force-dynamic";

export default async function AdminDealsPage() {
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
          Model deals and auto-route
        </h1>
        <p className="text-sm text-muted-foreground">
          Configure per-plan stretch multipliers, toggle models without
          redeploying, and tune Smart Auto-Route Peak UTC windows.
        </p>
      </div>
      <ModelDealsAdminClient />
    </div>
  );
}
