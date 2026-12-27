import { NextResponse } from "next/server";
import { z } from "zod";
import {
  effectiveModelCreditMultiplier,
  getDefaultModelDealsConfig,
  isValidCreditValueMultiplier,
  type ModelDealsConfig,
} from "@/lib/billing/model-deals";
import {
  getModelDealsConfig,
  saveModelDealsConfig,
  StaleModelDealPolicyError,
} from "@/lib/billing/model-deals-store";
import { getEnabledModelIdSet } from "@/lib/db/model-overrides";
import { isModelHardBlocked } from "@/lib/model-availability";
import { isUserAdmin } from "@/lib/db/users";
import { fetchAllLanguageModelsForAdmin } from "@/lib/models-with-context";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

async function requireAdmin(): Promise<boolean> {
  const session = await getServerSession();
  if (!session?.user?.id) return false;
  return isUserAdmin(session.user.id).catch(() => false);
}

const ruleSchema = z
  .object({
    enabled: z.boolean(),
    stretchMultiplier: z.number().min(0).max(20),
    creditValueMultiplier: z
      .number()
      .refine(isValidCreditValueMultiplier)
      .optional(),
    badge: z.string().max(40).optional(),
  })
  .refine(
    (rule) =>
      isValidCreditValueMultiplier(effectiveModelCreditMultiplier(rule)),
    {
      message: "Credit value must be 0 (sponsored) or between 0.05 and 20",
    },
  );

const dealsConfigSchema = z.object({
  updatedAt: z.string().datetime(),
  autoRoute: z.object({
    respectDeepSeekPeakUtc: z.boolean(),
    peakStartUtcHour: z.number().int().min(0).max(23),
    peakEndUtcHour: z.number().int().min(0).max(24),
    offPeakFlashModelId: z.string(),
    peakFlashModelId: z.string(),
    plannerModelId: z.string(),
  }),
  deals: z.array(
    z.object({
      modelId: z.string().trim().min(1),
      label: z.string().min(1),
      category: z.enum(["free", "flash", "mid", "frontier"]),
      defaultRule: ruleSchema,
      byPlan: z.record(z.string(), ruleSchema),
    }),
  ),
});

function inferCategory(modelId: string): "free" | "flash" | "mid" | "frontier" {
  const lower = modelId.toLowerCase();
  if (lower.endsWith(":free") || lower.includes("/free")) return "free";
  if (
    lower.includes("flash") ||
    lower.includes("mini") ||
    lower.includes("haiku")
  ) {
    return "flash";
  }
  return "frontier";
}

export async function GET() {
  if (!(await requireAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let config: ModelDealsConfig;
  let liveModels: Awaited<ReturnType<typeof fetchAllLanguageModelsForAdmin>>;
  let enabledModelIds: Set<string>;
  try {
    [config, liveModels, enabledModelIds] = await Promise.all([
      getModelDealsConfig(),
      fetchAllLanguageModelsForAdmin(),
      getEnabledModelIdSet(),
    ]);
  } catch {
    return NextResponse.json(
      { error: "Model credit settings are unavailable. Try again." },
      { status: 503 },
    );
  }

  const normalizeId = (id: string) => id.trim().toLowerCase();
  const savedById = new Map(
    config.deals.map((d) => [normalizeId(d.modelId), d]),
  );
  const liveIds = new Set<string>();
  const mergedDeals: ModelDealsConfig["deals"] = liveModels.flatMap((model) => {
    const normalizedId = normalizeId(model.id);
    if (liveIds.has(normalizedId)) return [];
    liveIds.add(normalizedId);
    const existing = savedById.get(normalizedId);
    if (existing) {
      return {
        ...existing,
        modelId: model.id,
        label: model.name || existing.label || model.id,
      };
    }
    const category = inferCategory(model.id);
    const isFree = category === "free";
    return {
      modelId: model.id,
      label: model.name || model.id,
      category,
      defaultRule: {
        enabled: true,
        stretchMultiplier: isFree ? 0 : 1,
        badge: isFree ? "Free ($0)" : "1x",
      },
      byPlan: {},
    };
  });

  // Never drop an existing configured row because the live catalog is
  // incomplete or a route is temporarily unavailable.
  mergedDeals.push(
    ...config.deals.filter((deal) => !liveIds.has(normalizeId(deal.modelId))),
  );
  return NextResponse.json(
    {
      ...config,
      deals: mergedDeals,
      // Access is independent from the per-plan deal-visibility flags.
      // Do not turn on a model, imply uptime, or select saved obsolete rows.
      enabledModelIds: liveModels
        .filter(
          (model) =>
            enabledModelIds.has(model.id) && !isModelHardBlocked(model.id),
        )
        .map((model) => model.id),
    },
    {
      headers: { "Cache-Control": "no-store" },
    },
  );
}

export async function PUT(req: Request) {
  if (!(await requireAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body: unknown = await req.json();
    if (
      body &&
      typeof body === "object" &&
      "reset" in body &&
      (body as { reset?: boolean }).reset === true
    ) {
      const revision = z
        .object({ updatedAt: z.string().datetime() })
        .safeParse(body);
      if (!revision.success) {
        return NextResponse.json(
          { error: "Refresh model credit settings before resetting." },
          { status: 409 },
        );
      }
      const saved = await saveModelDealsConfig(
        getDefaultModelDealsConfig(),
        revision.data.updatedAt,
      );
      return NextResponse.json({ success: true, config: saved });
    }

    const parsed = dealsConfigSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid deals configuration", details: parsed.error.issues },
        { status: 400 },
      );
    }

    const ids = parsed.data.deals.map((entry) => entry.modelId.toLowerCase());
    if (new Set(ids).size !== ids.length) {
      return NextResponse.json(
        { error: "Duplicate model ID" },
        { status: 400 },
      );
    }
    const saved = await saveModelDealsConfig(
      {
        updatedAt: parsed.data.updatedAt,
        autoRoute: parsed.data.autoRoute,
        deals: parsed.data.deals as ModelDealsConfig["deals"],
      },
      parsed.data.updatedAt,
    );
    return NextResponse.json({ success: true, config: saved });
  } catch (err) {
    if (err instanceof StaleModelDealPolicyError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    return NextResponse.json(
      { error: "Failed to save model credit settings" },
      { status: 500 },
    );
  }
}
