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
    peakEndUtcHour: z.number().int().min(0).max(23),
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

export async function GET() {
  if (!(await requireAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const config = await getModelDealsConfig();
  return NextResponse.json(config, {
    headers: { "Cache-Control": "no-store" },
  });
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
