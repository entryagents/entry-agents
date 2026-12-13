import { requireDesktopAuth } from "@/lib/auth/desktop-token";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { getPlanDefinition } from "@/lib/billing/plans";

export async function GET(req: Request) {
  const auth = requireDesktopAuth(req);
  if (!auth) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const billing = await getUserBillingState(auth.userId);
    const plan = getPlanDefinition(billing?.plan ?? "free");
    const balanceCents =
      (billing?.creditBalanceCents ?? 0) +
      (billing?.planGrantBalanceCents ?? 0);
    return Response.json(
      {
        user: {
          id: auth.userId,
          email: auth.email,
          name: auth.name,
        },
        plan: {
          id: plan.id,
          name: plan.name,
        },
        balanceCents,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to load account" },
      { status: 500 },
    );
  }
}
