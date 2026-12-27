import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import { managedFeatureDeniedResponse } from "@/lib/billing/managed-feature-access";
import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { triggerAutomationRun } from "@/lib/automations/runner";
import { getAutomationById } from "@/lib/db/automations";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ automationId: string }> };

export async function POST(_req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const { automationId } = await context.params;
  const automation = await getAutomationById(automationId);
  if (!automation || automation.userId !== auth.userId) {
    return Response.json({ error: "Automation not found" }, { status: 404 });
  }

  const access = await getUserManagedFeatureAccess(auth.userId, "automations");
  if (!access.allowed) return managedFeatureDeniedResponse(access);
  const result = await triggerAutomationRun({
    automation,
    triggerType: "manual",
  });

  if (!result.triggered) {
    return Response.json(
      { error: result.reason ?? "Could not start automation run", ...result },
      {
        status:
          result.code === "PLAN_UPGRADE_REQUIRED"
            ? 403
            : result.code === "BILLING_UNAVAILABLE"
              ? 503
              : 402,
      },
    );
  }

  return Response.json(result, { status: 201 });
}
