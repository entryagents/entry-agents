import { z } from "zod";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";
import {
  getSandboxPolicyConfig,
  saveSandboxPolicyConfig,
} from "@/lib/billing/sandbox-policy-store";

const sandboxPolicyUpdateSchema = z.object({
  standardOverflowCentsPerHour: z.number().int().min(0).max(500),
  heavyOverflowCentsPerHour: z.number().int().min(0).max(1000),
  ultraOverflowCentsPerHour: z.number().int().min(0).max(2000).optional(),
  includedHoursByPlan: z.record(z.string(), z.number().min(0).max(1000)),
  maxConcurrentVmsByTier: z
    .object({
      free: z.number().int().min(1).max(20),
      sprint: z.number().int().min(1).max(20),
      builder: z.number().int().min(1).max(20),
      scale: z.number().int().min(1).max(50),
    })
    .optional(),
  maxConcurrentVcpusByTier: z
    .object({
      free: z.number().int().min(1).max(32),
      sprint: z.number().int().min(1).max(32),
      builder: z.number().int().min(1).max(32),
      scale: z.number().int().min(1).max(64),
    })
    .optional(),
  idleDestroySeconds: z.object({
    free: z.number().int().min(30).max(3600),
    sprint: z.number().int().min(30).max(3600),
    builderPrimary: z.number().int().min(30).max(3600),
    builderSecondary: z.number().int().min(30).max(3600),
    scalePrimary: z.number().int().min(30).max(3600),
    scaleSecondary: z.number().int().min(30).max(3600),
  }),
});

async function requireAdmin() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return {
      ok: false as const,
      response: Response.json({ error: "Not authenticated" }, { status: 401 }),
    };
  }
  const admin = await isUserAdmin(session.user.id).catch(() => false);
  if (!admin) {
    return {
      ok: false as const,
      response: Response.json({ error: "Forbidden" }, { status: 403 }),
    };
  }
  return { ok: true as const };
}

export async function GET() {
  const auth = await requireAdmin();
  if (!auth.ok) return auth.response;

  const config = await getSandboxPolicyConfig();
  return Response.json({ config });
}

export async function PUT(req: Request) {
  const auth = await requireAdmin();
  if (!auth.ok) return auth.response;

  let body: z.infer<typeof sandboxPolicyUpdateSchema>;
  try {
    body = sandboxPolicyUpdateSchema.parse(await req.json());
  } catch {
    return Response.json(
      { error: "Invalid sandbox policy configuration" },
      { status: 400 },
    );
  }

  const saved = await saveSandboxPolicyConfig({
    ...body,
    updatedAt: new Date().toISOString(),
  });
  return Response.json({ ok: true, config: saved });
}
