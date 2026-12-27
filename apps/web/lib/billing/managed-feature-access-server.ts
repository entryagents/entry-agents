import "server-only";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { isUserAdmin } from "@/lib/db/users";
import {
  evaluateManagedFeatureAccess,
  type ManagedFeature,
  type ManagedFeatureAccess,
} from "./managed-feature-access";

/** Re-read the billed owner's role and plan at each admission boundary.
 * Read-only expiry policy avoids mutating balances merely to display access.
 * Billing lookup failures must never admit new background spending.
 */
export async function getUserManagedFeatureAccess(
  userId: string,
  feature: ManagedFeature,
): Promise<ManagedFeatureAccess> {
  try {
    if (await isUserAdmin(userId)) return { allowed: true };
    const billing = await getUserBillingState(userId, { skipAutoRevert: true });
    if (billing) {
      return evaluateManagedFeatureAccess({
        feature,
        plan: billing.plan,
        billingCycleAnchor: billing.billingCycleAnchor,
      });
    }
  } catch {
    // Fail closed without telling a paid user to upgrade due to an outage.
  }
  return {
    allowed: false,
    code: "BILLING_UNAVAILABLE",
    reason: "Plan verification is temporarily unavailable. Try again shortly.",
  };
}
