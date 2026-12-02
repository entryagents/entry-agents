export type ApiRateLimitTier =
  | "anonymous"
  | "free"
  | "plus"
  | "builder"
  | "admin";

export const PLAN_RATE_LIMITS_PER_MINUTE: Record<ApiRateLimitTier, number> = {
  anonymous: 60,
  free: 120,
  plus: 300,
  builder: 600,
  admin: 2000,
};

export function resolveApiRateLimitTier(params: {
  userId?: string | null;
  planId?: string | null;
  isAdmin?: boolean;
}): ApiRateLimitTier {
  if (params.isAdmin) return "admin";
  if (!params.userId) return "anonymous";
  const normalized = (params.planId ?? "free").toLowerCase();
  if (
    normalized === "entry" ||
    normalized === "builder" ||
    normalized === "pro" ||
    normalized === "max"
  ) {
    return "builder";
  }
  if (normalized === "plus") {
    return "plus";
  }
  return "free";
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, BucketEntry>();
const WINDOW_MS = 60_000;
const MAX_BUCKETS = 10_000;

export function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

export interface ApiRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtSeconds: number;
  retryAfterSeconds: number;
  headers: Record<string, string>;
}

export function checkPlanRateLimit(params: {
  key: string;
  tier: ApiRateLimitTier;
  nowMs?: number;
}): ApiRateLimitResult {
  const now = params.nowMs ?? Date.now();
  const limit = PLAN_RATE_LIMITS_PER_MINUTE[params.tier];

  if (buckets.size > MAX_BUCKETS) {
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(k);
      }
    }
  }

  let entry = buckets.get(params.key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + WINDOW_MS };
    buckets.set(params.key, entry);
  }

  entry.count += 1;
  const remaining = Math.max(0, limit - entry.count);
  const resetAtSeconds = Math.ceil(entry.resetAt / 1000);
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((entry.resetAt - now) / 1000),
  );
  const allowed = entry.count <= limit;

  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(limit),
    "X-RateLimit-Remaining": String(remaining),
    "X-RateLimit-Reset": String(resetAtSeconds),
    ...(allowed ? {} : { "Retry-After": String(retryAfterSeconds) }),
  };

  return {
    allowed,
    limit,
    remaining,
    resetAtSeconds,
    retryAfterSeconds,
    headers,
  };
}

export function rateLimitExceededResponse(
  result: ApiRateLimitResult,
): Response {
  return Response.json(
    { error: "Rate limit exceeded. Please try again shortly." },
    { status: 429, headers: result.headers },
  );
}

export function methodNotAllowedResponse(allowed: readonly string[]): Response {
  const allowHeader = allowed.join(", ");
  return Response.json(
    { error: `Method not allowed. Allowed: ${allowHeader}` },
    {
      status: 405,
      headers: {
        Allow: allowHeader,
      },
    },
  );
}

export function optionsAllowedResponse(allowed: readonly string[]): Response {
  const allowHeader = allowed.join(", ");
  return new Response(null, {
    status: 204,
    headers: {
      Allow: allowHeader,
      "Access-Control-Allow-Methods": allowHeader,
    },
  });
}
