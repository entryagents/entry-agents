import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import { managedFeatureDeniedResponse } from "@/lib/billing/managed-feature-access";
import { z } from "zod";
import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import {
  getRepoReviewConfig,
  getRepoReviewDispatchPolicy,
  hasRepoReviewConfigCaseAlias,
  upsertRepoReviewConfig,
} from "@/lib/db/automations";

import { getUserOctokit } from "@/lib/github/client";
import { resolveReviewConfigIdentity } from "@/lib/github/review-config-identity";
import { verifyReviewRepoAccess } from "@/lib/github/review-repo-access";

export const dynamic = "force-dynamic";

const upsertSchema = z.object({
  repoOwner: z.string().trim().min(1).max(100),
  repoName: z.string().trim().min(1).max(100),
  enabled: z.boolean().default(false),
  autoReviewDrafts: z.boolean().default(false),
  triggerOnMention: z.boolean().default(true),
  runSandboxChecks: z.boolean().default(false),
  modelId: z.string().trim().max(120).nullable().optional(),
  customRules: z.string().trim().max(10_000).nullable().optional(),
  ignorePatterns: z
    .array(z.string().trim().min(1).max(120))
    .max(30)
    .nullable()
    .optional(),
  notifyEmail: z.boolean().default(true),
});

export async function GET(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const owner = url.searchParams.get("owner")?.trim();
  const repo = url.searchParams.get("repo")?.trim();
  if (!owner || !repo) {
    return Response.json(
      { error: "owner and repo are required" },
      { status: 400 },
    );
  }

  const [config, access, caseAlias] = await Promise.all([
    getRepoReviewConfig(auth.userId, owner, repo),
    getUserManagedFeatureAccess(auth.userId, "prReviews"),
    hasRepoReviewConfigCaseAlias(auth.userId, owner, repo),
  ]);
  return Response.json({
    access,
    caseAlias,
    config: config ?? {
      id: "",
      repoOwner: owner,
      repoName: repo,
      enabled: false,
      autoReviewDrafts: false,
      triggerOnMention: true,
      runSandboxChecks: false,
      modelId: null,
      customRules: null,
      ignorePatterns: null,
      notifyEmail: true,
    },
  });
}

export async function PUT(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const rawBody = await req.json().catch(() => null);
  const parsed = upsertSchema.safeParse(rawBody);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid review config", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const d = parsed.data;
  if (d.enabled || d.triggerOnMention) {
    const planAccess = await getUserManagedFeatureAccess(
      auth.userId,
      "prReviews",
    );
    if (!planAccess.allowed) return managedFeatureDeniedResponse(planAccess);
  }
  const access = await verifyReviewRepoAccess({
    userId: auth.userId,
    repoOwner: d.repoOwner,
    repoName: d.repoName,
  });
  if (!access) {
    return Response.json(
      {
        error:
          "Repository write access and an Entry GitHub App installation are required",
      },
      { status: 403 },
    );
  }
  // Resolve the current canonical repository path, not the request alias.
  // GitHub can redirect old names after a transfer or rename; do not migrate,
  // copy, or activate a paid configuration on a different ownership path.
  const repository = await (async () => {
    const octokit = await getUserOctokit(auth.userId);
    if (!octokit) return null;
    const result = await octokit.rest.repos.get({
      owner: d.repoOwner,
      repo: d.repoName,
      request: { signal: AbortSignal.timeout(10_000) },
    });
    return result.data;
  })().catch(() => null);
  if (!repository) {
    return Response.json(
      { error: "Repository verification unavailable. No settings saved." },
      { status: 503 },
    );
  }
  const identity = resolveReviewConfigIdentity(
    d,
    access.repositoryId,
    repository,
  );
  if (!identity) {
    return Response.json(
      {
        error:
          "Repository identity changed or access could not be verified. Reopen the current repository before saving. No settings saved.",
      },
      { status: 409 },
    );
  }
  // A differently cased legacy row is ambiguous, not consent to enable a
  // second paid trigger. A canonical explicit opt-out remains available.
  if (
    (d.enabled || d.triggerOnMention) &&
    (await getRepoReviewDispatchPolicy(identity.repoOwner, identity.repoName))
      .caseAlias
  ) {
    return Response.json(
      {
        error:
          "A differently cased review configuration exists. No settings copied or paid triggers enabled. Disable both triggers to save an explicit opt-out; contact support to resolve the older configuration.",
      },
      { status: 409 },
    );
  }
  const config = await upsertRepoReviewConfig({
    userId: auth.userId,
    ...identity,
    enabled: d.enabled,
    autoReviewDrafts: d.autoReviewDrafts,
    triggerOnMention: d.triggerOnMention,
    runSandboxChecks: d.runSandboxChecks,
    modelId: d.modelId ?? null,
    customRules: d.customRules ?? null,
    ignorePatterns: d.ignorePatterns ?? null,
    notifyEmail: d.notifyEmail,
  });

  return Response.json({ config });
}
