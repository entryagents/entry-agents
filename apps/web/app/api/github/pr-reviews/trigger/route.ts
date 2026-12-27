import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import { managedFeatureDeniedResponse } from "@/lib/billing/managed-feature-access";
import { z } from "zod";
import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import { triggerPrReviewRun } from "@/lib/automations/runner";
import { getRepoReviewConfig } from "@/lib/db/automations";

export const dynamic = "force-dynamic";

const triggerSchema = z.object({
  repoOwner: z.string().trim().min(1).max(100),
  repoName: z.string().trim().min(1).max(100),
  prNumber: z.number().int().positive(),
  prTitle: z.string().max(300).nullable().optional(),
  prUrl: z.string().url().nullable().optional(),
  headSha: z.string().min(1).max(64).optional(),
  headBranch: z.string().max(200).nullable().optional(),
  baseBranch: z.string().max(200).nullable().optional(),
  customInstruction: z.string().max(4000).nullable().optional(),
});

export async function POST(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const rawBody = await req.json().catch(() => null);
  const parsed = triggerSchema.safeParse(rawBody);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid trigger request", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const access = await getUserManagedFeatureAccess(auth.userId, "prReviews");
  if (!access.allowed) return managedFeatureDeniedResponse(access);
  const d = parsed.data;
  const config = await getRepoReviewConfig(
    auth.userId,
    d.repoOwner,
    d.repoName,
  );
  const result = await triggerPrReviewRun({
    userId: auth.userId,
    config,
    repoOwner: d.repoOwner,
    repoName: d.repoName,
    prNumber: d.prNumber,
    prTitle: d.prTitle ?? null,
    prUrl: d.prUrl ?? null,
    headSha: d.headSha ?? `manual-${Date.now()}`,
    headBranch: d.headBranch ?? null,
    baseBranch: d.baseBranch ?? null,
    triggerType: "manual",
    customInstruction: d.customInstruction ?? null,
  });

  if (!result.triggered) {
    return Response.json(
      { error: result.reason ?? "Could not start PR review", ...result },
      {
        status:
          result.code === "PLAN_UPGRADE_REQUIRED"
            ? 403
            : result.code === "BILLING_UNAVAILABLE" ||
                result.code === "REVIEW_START_UNCONFIRMED"
              ? 503
              : result.code === "REVIEW_ALREADY_RUNNING"
                ? 409
                : 402,
      },
    );
  }

  return Response.json(result, { status: 201 });
}
