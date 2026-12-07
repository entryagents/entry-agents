import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getDefaultModelDealsConfig,
  type ModelDealsConfig,
} from "@/lib/billing/model-deals";
import {
  getModelDealsConfig,
  saveModelDealsConfig,
} from "@/lib/billing/model-deals-store";
import { isUserAdmin } from "@/lib/db/users";
import { fetchAllLanguageModelsForAdmin } from "@/lib/models-with-context";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

async function requireAdmin(): Promise<boolean> {
  const session = await getServerSession();
  if (!session?.user?.id) return false;
  return isUserAdmin(session.user.id).catch(() => false);
}

const ruleSchema = z.object({
  enabled: z.boolean(),
  stretchMultiplier: z.number().min(0).max(20),
  badge: z.string().max(40).optional(),
});

const dealsConfigSchema = z.object({
  autoRoute: z.object({
    respectDeepSeekPeakUtc: z.boolean(),
    peakStartUtcHour: z.number().int().min(0).max(23),
    peakEndUtcHour: z.number().int().min(0).max(24),
    offPeakFlashModelId: z.string().min(1),
    peakFlashModelId: z.string().min(1),
    plannerModelId: z.string().min(1),
  }),
  deals: z.array(
    z.object({
      modelId: z.string().min(1),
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
  const [config, liveModels] = await Promise.all([
    getModelDealsConfig(),
    fetchAllLanguageModelsForAdmin().catch(() => []),
  ]);

  const savedById = new Map(config.deals.map((d) => [d.modelId, d]));
  const mergedDeals: ModelDealsConfig["deals"] = [];

  for (const model of liveModels) {
    const existing = savedById.get(model.id);
    if (existing) {
      mergedDeals.push(existing);
      savedById.delete(model.id);
    } else {
      const category = inferCategory(model.id);
      const isFree = category === "free";
      const defaultRule = {
        enabled: true,
        stretchMultiplier: isFree ? 0 : 1,
        badge: isFree ? "Free ($0)" : "1x",
      };
      mergedDeals.push({
        modelId: model.id,
        label: model.name || model.id,
        category,
        defaultRule,
        byPlan: {},
      });
    }
  }

  // Keep any manually saved deals that aren't currently in the live list
  for (const remaining of savedById.values()) {
    mergedDeals.push(remaining);
  }

  return NextResponse.json(
    { ...config, deals: mergedDeals },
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
      const saved = await saveModelDealsConfig(getDefaultModelDealsConfig());
      return NextResponse.json({ success: true, config: saved });
    }

    const parsed = dealsConfigSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid deals configuration", details: parsed.error.issues },
        { status: 400 },
      );
    }

    const saved = await saveModelDealsConfig({
      updatedAt: new Date().toISOString(),
      autoRoute: parsed.data.autoRoute,
      deals: parsed.data.deals as ModelDealsConfig["deals"],
    });
    return NextResponse.json({ success: true, config: saved });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save deals" },
      { status: 500 },
    );
  }
}
