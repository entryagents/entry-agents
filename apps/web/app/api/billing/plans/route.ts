import { PLAN_CATALOG, PLAN_IDS } from "@/lib/billing/plans";
import {
  checkPlanRateLimit,
  getClientIp,
  methodNotAllowedResponse,
  optionsAllowedResponse,
  rateLimitExceededResponse,
} from "@/lib/api-rate-limit";

const ACTIVE_PLAN_IDS = new Set(["free", "plus", "entry"]);
const ALLOWED_METHODS = ["GET", "HEAD", "OPTIONS"] as const;

export async function GET(req: Request) {
  const rl = checkPlanRateLimit({
    key: `plans:${getClientIp(req)}`,
    tier: "anonymous",
  });
  if (!rl.allowed) {
    return rateLimitExceededResponse(rl);
  }

  const plans = PLAN_IDS.filter((id) => ACTIVE_PLAN_IDS.has(id)).map((id) => {
    const plan = PLAN_CATALOG[id];
    return {
      id: plan.id,
      slug: plan.id === "entry" ? "builder" : plan.id,
      name: plan.name,
      priceUsdCents: plan.priceUsdCents,
      creditGrantCents: plan.creditGrantCents,
      modelAccess: plan.modelAccess,
    };
  });

  return Response.json(
    { plans },
    {
      headers: {
        ...rl.headers,
        "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
      },
    },
  );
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
