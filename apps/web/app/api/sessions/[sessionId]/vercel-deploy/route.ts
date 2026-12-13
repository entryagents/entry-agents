import { connectSandbox, type SandboxState } from "@entry-agents/sandbox";
import { z } from "zod";
import {
  requireAuthenticatedUser,
  requireOwnedSession,
  requireOwnedSessionWithSandboxGuard,
} from "@/app/api/sessions/_lib/session-context";
import { getVercelProjectLinkByRepo } from "@/lib/db/vercel-project-links";
import { hasRuntimeSandboxState } from "@/lib/sandbox/utils";
import {
  captureDeploymentPreviewImage,
  collectWorkspaceFilesForDeploy,
  createVercelDeployment,
  deriveVerifiedDeploymentStatus,
  ensureVercelProtectionBypassSecret,
  getVercelDeploymentStatus,
  getVercelProjectProtection,
  listRecentVercelDeployments,
  listVercelTeams,
  probeDeploymentAnonymously,
  sanitizeVercelProjectName,
  updateVercelProjectVisibility,
  type VercelBuildLogLine,
  type VercelDeploymentSummary,
  type VercelDeploymentVisibility,
  type VercelTeamSummary,
  type VercelVerifiedStatus,
} from "@/lib/vercel/deploy";
import { hasVercelAccountLinked } from "@/lib/vercel/token";

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

const deployRequestSchema = z.object({
  projectName: z.string().trim().min(1).max(100),
  target: z.enum(["production", "preview"]).default("production"),
  teamId: z.string().trim().min(1).nullable().optional(),
  visibility: z.enum(["public", "private"]).default("public"),
});

const visibilityPatchSchema = z.object({
  projectName: z.string().trim().min(1).max(100),
  teamId: z.string().trim().min(1).nullable().optional(),
  visibility: z.enum(["public", "private"]),
  deploymentId: z.string().trim().min(1).optional(),
  url: z.string().url().optional(),
  capturePreview: z.boolean().optional(),
});

export interface VercelDeployGetResponse {
  connected: boolean;
  suggestedProjectName: string;
  linkedTeamId: string | null;
  visibility: VercelDeploymentVisibility;
  teams?: VercelTeamSummary[];
  deployment?: VercelDeploymentSummary;
  recentDeployments?: VercelDeploymentSummary[];
  logs?: VercelBuildLogLine[];
  previewImage?: string | null;
  previewMimeType?: "image/jpeg" | "image/png";
  previewUnavailable?: boolean;
  error?: string;
}

export interface VercelDeployPostResponse {
  ok: boolean;
  deployment?: VercelDeploymentSummary;
  usedTeamId?: string | null;
  visibility?: VercelDeploymentVisibility;
  visibilityError?: string | null;
  error?: string;
}

export interface VercelDeployPatchResponse {
  ok: boolean;
  visibility?: VercelDeploymentVisibility;
  verifiedStatus?: VercelVerifiedStatus;
  previewImage?: string | null;
  previewMimeType?: "image/jpeg" | "image/png";
  previewUnavailable?: boolean;
  error?: string;
}

async function captureVerifiedThumbnail(params: {
  sandboxState: SandboxState | null | undefined;
  userId: string;
  projectName: string;
  teamId: string | null;
  url: string;
  verifiedStatus: VercelVerifiedStatus;
}): Promise<{
  previewImage: string | null;
  previewMimeType?: "image/jpeg" | "image/png";
  previewUnavailable: boolean;
}> {
  if (
    !params.sandboxState ||
    !hasRuntimeSandboxState(params.sandboxState) ||
    (params.verifiedStatus !== "live" && params.verifiedStatus !== "private")
  ) {
    return { previewImage: null, previewUnavailable: true };
  }

  let bypassSecret: string | null = null;
  if (params.verifiedStatus === "private") {
    bypassSecret = await ensureVercelProtectionBypassSecret({
      userId: params.userId,
      projectName: params.projectName,
      teamId: params.teamId,
    }).catch(() => null);
    // Without a bypass secret on a private deploy, never capture Vercel's login page.
    if (!bypassSecret) {
      return { previewImage: null, previewUnavailable: true };
    }
  }

  const sandbox = await connectSandbox(params.sandboxState, {
    lightweight: true,
  }).catch(() => null);
  if (!sandbox) {
    return { previewImage: null, previewUnavailable: true };
  }

  const captured = await captureDeploymentPreviewImage(sandbox, params.url, {
    bypassSecret,
  });
  if (!captured) {
    return { previewImage: null, previewUnavailable: true };
  }

  return {
    previewImage: captured.image,
    previewMimeType: captured.mimeType,
    previewUnavailable: false,
  };
}

export async function GET(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) return authResult.response;

  const { sessionId } = await context.params;
  const sessionContext = await requireOwnedSession({
    userId: authResult.userId,
    sessionId,
  });
  if (!sessionContext.ok) return sessionContext.response;

  const { sessionRecord } = sessionContext;
  const connected = await hasVercelAccountLinked(authResult.userId);

  const linkedProject =
    sessionRecord.repoOwner && sessionRecord.repoName
      ? await getVercelProjectLinkByRepo(
          authResult.userId,
          sessionRecord.repoOwner,
          sessionRecord.repoName,
        ).catch(() => null)
      : null;

  const suggestedProjectName = sanitizeVercelProjectName(
    linkedProject?.projectName ||
      sessionRecord.repoName ||
      sessionRecord.title ||
      "entry-app",
  );
  const linkedTeamId = linkedProject?.teamId ?? null;

  const searchParams = new URL(req.url).searchParams;
  const deploymentId = searchParams.get("deploymentId")?.trim();
  const requestedProjectName =
    searchParams.get("projectName")?.trim() || suggestedProjectName;
  const requestedTeamId = searchParams.get("teamId")?.trim() || linkedTeamId;
  const includeLogs = searchParams.get("logs") === "1";
  const capturePreview = searchParams.get("capturePreview") === "1";

  if (!connected) {
    return Response.json({
      connected: false,
      suggestedProjectName,
      linkedTeamId,
      visibility: "public",
      teams: [],
      recentDeployments: [],
    } satisfies VercelDeployGetResponse);
  }

  if (!deploymentId) {
    const teams = await listVercelTeams(authResult.userId).catch(() => []);
    const defaultTeamId = requestedTeamId ?? teams[0]?.id ?? null;

    const projectInfo = await getVercelProjectProtection({
      userId: authResult.userId,
      projectName: requestedProjectName,
      teamId: defaultTeamId,
    }).catch(() => ({
      exists: false,
      projectId: null,
      visibility: "public" as const,
      protectionBypassSecret: null,
      productionDomains: [],
    }));

    const recentDeployments = await listRecentVercelDeployments({
      userId: authResult.userId,
      projectName: requestedProjectName,
      teamId: defaultTeamId,
      limit: 10,
      projectDomains: projectInfo.productionDomains,
    }).catch(() => []);

    // Verify status for the latest production & latest preview deployments so
    // the modal immediately shows accurate verified status on open.
    const latestProd = recentDeployments.find((d) => d.target === "production");
    const latestPrev = recentDeployments.find((d) => d.target === "preview");
    await Promise.all(
      [latestProd, latestPrev].map(async (dep) => {
        if (!dep) return;
        if (dep.readyState === "READY" && dep.url) {
          const probe = await probeDeploymentAnonymously(dep.url);
          dep.verifiedStatus = deriveVerifiedDeploymentStatus({
            readyState: dep.readyState,
            probe,
            projectVisibility: projectInfo.visibility,
          });
        } else {
          dep.verifiedStatus = deriveVerifiedDeploymentStatus({
            readyState: dep.readyState,
            probe: null,
            projectVisibility: projectInfo.visibility,
          });
        }
      }),
    );

    return Response.json({
      connected: true,
      suggestedProjectName,
      linkedTeamId: defaultTeamId,
      visibility: projectInfo.visibility,
      teams,
      recentDeployments,
    } satisfies VercelDeployGetResponse);
  }

  try {
    const projectInfo = await getVercelProjectProtection({
      userId: authResult.userId,
      projectName: requestedProjectName,
      teamId: requestedTeamId,
    }).catch(() => ({
      exists: false,
      projectId: null,
      visibility: "public" as const,
      protectionBypassSecret: null,
      productionDomains: [],
    }));

    const { deployment, logs } = await getVercelDeploymentStatus({
      userId: authResult.userId,
      deploymentId,
      teamId: requestedTeamId,
      includeLogs,
      projectDomains: projectInfo.productionDomains,
      projectVisibility: projectInfo.visibility,
    });

    let previewImage: string | null | undefined;
    let previewMimeType: "image/jpeg" | "image/png" | undefined;
    let previewUnavailable: boolean | undefined;

    if (capturePreview && deployment.readyState === "READY" && deployment.url) {
      const thumb = await captureVerifiedThumbnail({
        sandboxState: sessionRecord.sandboxState,
        userId: authResult.userId,
        projectName: deployment.name || requestedProjectName,
        teamId: requestedTeamId,
        url: deployment.url,
        verifiedStatus: deployment.verifiedStatus ?? "live",
      });
      previewImage = thumb.previewImage;
      previewMimeType = thumb.previewMimeType;
      previewUnavailable = thumb.previewUnavailable;
    }

    return Response.json({
      connected: true,
      suggestedProjectName,
      linkedTeamId: requestedTeamId,
      visibility: projectInfo.visibility,
      deployment,
      logs,
      ...(previewImage !== undefined
        ? { previewImage, previewMimeType, previewUnavailable }
        : {}),
    } satisfies VercelDeployGetResponse);
  } catch (error) {
    return Response.json(
      {
        connected: true,
        suggestedProjectName,
        linkedTeamId: requestedTeamId,
        visibility: "public",
        error:
          error instanceof Error
            ? error.message
            : "Could not check deployment status",
      } satisfies VercelDeployGetResponse,
      { status: 500 },
    );
  }
}

export async function POST(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) return authResult.response;

  const { sessionId } = await context.params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json(
      {
        ok: false,
        error: "Invalid request body",
      } satisfies VercelDeployPostResponse,
      { status: 400 },
    );
  }

  const parsed = deployRequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      {
        ok: false,
        error: "Enter a valid project name",
      } satisfies VercelDeployPostResponse,
      { status: 400 },
    );
  }

  const sessionContext = await requireOwnedSessionWithSandboxGuard({
    userId: authResult.userId,
    sessionId,
    sandboxGuard: hasRuntimeSandboxState,
    sandboxErrorMessage: "Workspace sandbox is not running yet",
  });
  if (!sessionContext.ok) return sessionContext.response;

  const { sessionRecord } = sessionContext;
  if (!sessionRecord.sandboxState) {
    return Response.json(
      {
        ok: false,
        error: "Workspace sandbox is not initialized",
      } satisfies VercelDeployPostResponse,
      { status: 400 },
    );
  }

  try {
    const sandbox = await connectSandbox(sessionRecord.sandboxState, {
      lightweight: true,
    });
    const files = await collectWorkspaceFilesForDeploy(sandbox);
    const result = await createVercelDeployment({
      userId: authResult.userId,
      projectName: parsed.data.projectName,
      teamId: parsed.data.teamId ?? null,
      target: parsed.data.target,
      visibility: parsed.data.visibility,
      files,
    });

    return Response.json({
      ok: true,
      deployment: result.deployment,
      usedTeamId: result.usedTeamId,
      visibility: parsed.data.visibility,
      visibilityError: result.visibilityError,
    } satisfies VercelDeployPostResponse);
  } catch (error) {
    return Response.json(
      {
        ok: false,
        error:
          error instanceof Error ? error.message : "Deployment failed to start",
      } satisfies VercelDeployPostResponse,
      { status: 500 },
    );
  }
}

export async function PATCH(req: Request, context: RouteContext) {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) return authResult.response;

  const { sessionId } = await context.params;
  const sessionContext = await requireOwnedSession({
    userId: authResult.userId,
    sessionId,
  });
  if (!sessionContext.ok) return sessionContext.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json(
      {
        ok: false,
        error: "Invalid request body",
      } satisfies VercelDeployPatchResponse,
      { status: 400 },
    );
  }

  const parsed = visibilityPatchSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      {
        ok: false,
        error: "Invalid visibility update payload",
      } satisfies VercelDeployPatchResponse,
      { status: 400 },
    );
  }

  try {
    const updated = await updateVercelProjectVisibility({
      userId: authResult.userId,
      projectName: parsed.data.projectName,
      teamId: parsed.data.teamId ?? null,
      visibility: parsed.data.visibility,
    });

    let verifiedStatus: VercelVerifiedStatus | undefined;
    let previewImage: string | null | undefined;
    let previewMimeType: "image/jpeg" | "image/png" | undefined;
    let previewUnavailable: boolean | undefined;

    if (parsed.data.url) {
      const probe = await probeDeploymentAnonymously(parsed.data.url);
      verifiedStatus = deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe,
        projectVisibility: updated.visibility,
      });

      if (parsed.data.capturePreview !== false) {
        const thumb = await captureVerifiedThumbnail({
          sandboxState: sessionContext.sessionRecord.sandboxState,
          userId: authResult.userId,
          projectName: parsed.data.projectName,
          teamId: parsed.data.teamId ?? null,
          url: parsed.data.url,
          verifiedStatus,
        });
        previewImage = thumb.previewImage;
        previewMimeType = thumb.previewMimeType;
        previewUnavailable = thumb.previewUnavailable;
      }
    }

    return Response.json({
      ok: true,
      visibility: updated.visibility,
      verifiedStatus,
      ...(previewImage !== undefined
        ? { previewImage, previewMimeType, previewUnavailable }
        : {}),
    } satisfies VercelDeployPatchResponse);
  } catch (error) {
    return Response.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Could not update project visibility on Vercel",
      } satisfies VercelDeployPatchResponse,
      { status: 500 },
    );
  }
}
