import { filterModelsForSession } from "@/lib/model-access";
import { fetchAvailableLanguageModelsWithContext } from "@/lib/models-with-context";
import { getServerSession } from "@/lib/session/get-server-session";
import {
  getAutoModeEnabled,
  getFreeTierGateStatus,
  getFreeTierModelId,
  parseAdminFreeTierModels,
} from "@/lib/db/platform-settings";
import { isUserAdmin } from "@/lib/db/users";
import { getUserBillingState } from "@/lib/billing/credit-ledger";
import { getPlanDefinition } from "@/lib/billing/plans";
import { resolveModelDealRule } from "@/lib/billing/model-deals";
import { getModelDealsConfig } from "@/lib/billing/model-deals-store";
import type { ModelCreditValues } from "@/lib/model-credit-notice";
import {
  checkPlanRateLimit,
  getClientIp,
  methodNotAllowedResponse,
  optionsAllowedResponse,
  rateLimitExceededResponse,
  resolveApiRateLimitTier,
} from "@/lib/api-rate-limit";

const CACHE_CONTROL = "private, no-store";
const ALLOWED_METHODS = ["GET", "HEAD", "OPTIONS"] as const;

export interface CreditGateStatus {
  blocked: boolean;
  reason: string | null;
  /** "free" once the one-time trial credit is spent; "paid" once a
   * paid plan's balance hits zero mid-cycle. Lets the client show a
   * different CTA (upgrade vs. top up) without re-deriving it. Null with
   * blocked=true means billing temporarily unavailable, not an entitlement. */
  kind: "free" | "paid" | null;
}

export async function GET(req: Request) {
  try {
    const [session, models] = await Promise.all([
      getServerSession(),
      fetchAvailableLanguageModelsWithContext(),
    ]);

    const isAdminUser = session?.user?.id
      ? await isUserAdmin(session.user.id).catch(() => false)
      : false;
    const [freeTierGate, configuredFreeModelId, autoModeEnabled] =
      await Promise.all([
        isAdminUser ? Promise.resolve(null) : getFreeTierGateStatus(),
        getFreeTierModelId(),
        getAutoModeEnabled().catch(() => true),
      ]);
    const freeModelConfig = parseAdminFreeTierModels(configuredFreeModelId);
    // Preserve the platform Auto flag. A private, account-bound UI hint is
    // separate and only emitted for the configured opted-in admin owner.
    let snapPilotPreviewAccountId: string | null = null;
    if (isAdminUser && session?.user?.id && !autoModeEnabled) {
      try {
        const { getSnapPilotPreviewAvailability } =
          await import("@/lib/model-routing/snap-runtime-store");
        if (await getSnapPilotPreviewAvailability(session.user.id))
          snapPilotPreviewAccountId = session.user.id;
      } catch {
        // Pilot UI is fail-closed and must not disrupt model/catalog access.
      }
    }

    let creditGate: CreditGateStatus | null = null;
    let creditBalanceCents: number | null = null;
    let userPlan: { id: string; modelAccess: "starter-only" | "all" } | null =
      null;
    if (session?.user?.id && !isAdminUser) {
      const billingState = await getUserBillingState(session.user.id).catch(
        () => null,
      );
      if (
        !billingState ||
        !Number.isSafeInteger(billingState.creditBalanceCents)
      ) {
        // A missing billing row or failed lookup is not evidence of a Free
        // plan or exhausted balance. The composer presents a retry, never an offer.
        creditGate = {
          blocked: true,
          reason: "Account usage is temporarily unavailable. Retry shortly.",
          kind: null,
        };
      } else {
        // A settled debit can exceed the previous balance. Preserve the
        // existing exhausted-credit gate, but there is no spendable credit
        // below zero. Never modify the ledger just to display the quote.
        creditBalanceCents = Math.max(0, billingState.creditBalanceCents);
        const plan = getPlanDefinition(billingState.plan);
        const effectiveModelAccess = freeModelConfig.allowAll
          ? "all"
          : plan.modelAccess;
        userPlan = { id: plan.id, modelAccess: effectiveModelAccess };
        if (billingState.creditBalanceCents <= 0) {
          creditGate = {
            blocked: true,
            reason:
              plan.modelAccess === "starter-only"
                ? "Free tier ended — upgrade your account to use Entry"
                : "You're out of credit — top up to keep chatting",
            kind: plan.modelAccess === "starter-only" ? "free" : "paid",
          };
        }
      }
    }

    const tier = resolveApiRateLimitTier({
      userId: session?.user?.id,
      planId: userPlan?.id,
      isAdmin: isAdminUser,
    });
    const rl = checkPlanRateLimit({
      key: `models:${session?.user?.id ?? getClientIp(req)}`,
      tier,
    });
    if (!rl.allowed) {
      return rateLimitExceededResponse(rl);
    }

    const isPaidUser = Boolean(userPlan?.id && userPlan.id !== "free");
    const effectiveFreeTierGate =
      !isAdminUser &&
      userPlan &&
      !isPaidUser &&
      freeTierGate &&
      !freeTierGate.enabled
        ? { enabled: false, reason: freeTierGate.reason }
        : null;

    const availableModels = filterModelsForSession(models, session, req.url);
    let modelCreditValues: ModelCreditValues | null = null;
    if (session?.user?.id && userPlan && creditBalanceCents !== null) {
      const config = await getModelDealsConfig().catch(() => null);
      if (config) {
        const plan = getPlanDefinition(userPlan.id);
        modelCreditValues = {
          accountId: session.user.id,
          planId: plan.id,
          creditBalanceCents,
          dealsUpdatedAt: config.updatedAt,
          byModel: Object.fromEntries(
            availableModels.map((model) => [
              model.id,
              resolveModelDealRule(model.id, plan.id, config).stretchMultiplier,
            ]),
          ),
        };
      }
    }

    return Response.json(
      {
        models: availableModels,
        modelCreditValues,
        freeTierGate: effectiveFreeTierGate,
        creditGate,
        userPlan,
        freePlanModelId: freeModelConfig.primaryModelId,
        freeTierAllowedModelIds: freeModelConfig.allowedModelIds,
        autoModeEnabled,
        ...(snapPilotPreviewAccountId ? { snapPilotPreviewAccountId } : {}),
      },
      {
        headers: {
          ...rl.headers,
          "Cache-Control": CACHE_CONTROL,
          Vary: "Cookie",
        },
      },
    );
  } catch (error) {
    console.error("Failed to fetch available models:", error);
    return Response.json(
      { error: "Failed to fetch available models" },
      { status: 500 },
    );
  }
}

export function OPTIONS() {
  return optionsAllowedResponse(ALLOWED_METHODS);
}

export function POST() {
  return methodNotAllowedResponse(ALLOWED_METHODS);
}
export const PUT = POST;
export const PATCH = POST;
export const DELETE = POST;
