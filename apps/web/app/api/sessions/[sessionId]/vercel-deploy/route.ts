import { connectSandbox } from "@entry-agents/sandbox";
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
  getVercelDeploymentStatus,
  listRecentVercelDeployments,
  listVercelTeams,
  sanitizeVercelProjectName,
  type VercelBuildLogLine,
  type VercelDeploymentSummary,
  type VercelTeamSummary,
} from "@/lib/vercel/deploy";
import { hasVercelAccountLinked } from "@/lib/vercel/token";

type RouteContext = {
  params: Promise<{ sessionId: string }>;
};

const deployRequestSchema = z.object({
  projectName: z.string().trim().min(1).max(100),
  target: z.enum(["production", "preview"]).default("production"),
  teamId: z.string().trim().min(1).nullable().optional(),
});

export interface VercelDeployGetResponse {
  connected: boolean;
  suggestedProjectName: string;
  linkedTeamId: string | null;
  teams?: VercelTeamSummary[];
  deployment?: VercelDeploymentSummary;
  recentDeployments?: VercelDeploymentSummary[];
  logs?: VercelBuildLogLine[];
  previewImage?: string | null;
  previewMimeType?: "image/jpeg" | "image/png";
  error?: string;
}

export interface VercelDeployPostResponse {
  ok: boolean;
  deployment?: VercelDeploymentSummary;
  error?: string;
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
  const requestedTeamId = searchParams.get("teamId")?.trim() || linkedTeamId;
  const includeLogs = searchParams.get("logs") === "1";
  const capturePreview = searchParams.get("capturePreview") === "1";

  if (!deploymentId || !connected) {
    const teams = connected
      ? await listVercelTeams(authResult.userId).catch(() => [])
      : [];
    const defaultTeamId = linkedTeamId ?? teams[0]?.id ?? null;
    const recentDeployments = connected
      ? await listRecentVercelDeployments({
          userId: authResult.userId,
          projectName: suggestedProjectName,
          teamId: defaultTeamId,
          limit: 4,
        }).catch(() => [])
      : [];
    return Response.json({
      connected,
      suggestedProjectName,
      linkedTeamId: defaultTeamId,
      teams,
      recentDeployments,
    } satisfies VercelDeployGetResponse);
  }

  try {
    const { deployment, logs } = await getVercelDeploymentStatus({
      userId: authResult.userId,
      deploymentId,
      teamId: requestedTeamId,
      includeLogs,
    });

    let previewImage: string | null | undefined;
    let previewMimeType: "image/jpeg" | "image/png" | undefined;

    if (
      capturePreview &&
      deployment.readyState === "READY" &&
      deployment.url &&
      sessionRecord.sandboxState &&
      hasRuntimeSandboxState(sessionRecord.sandboxState)
    ) {
      const sandbox = await connectSandbox(sessionRecord.sandboxState, {
        lightweight: true,
      }).catch(() => null);
      if (sandbox) {
        const captured = await captureDeploymentPreviewImage(
          sandbox,
          deployment.url,
        );
        if (captured) {
          previewImage = captured.image;
          previewMimeType = captured.mimeType;
        }
      }
    }

    return Response.json({
      connected,
      suggestedProjectName,
      linkedTeamId,
      deployment,
      logs,
      ...(previewImage !== undefined ? { previewImage, previewMimeType } : {}),
    } satisfies VercelDeployGetResponse);
  } catch (error) {
    return Response.json(
      {
        connected,
        suggestedProjectName,
        linkedTeamId,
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
    const deployment = await createVercelDeployment({
      userId: authResult.userId,
      projectName: parsed.data.projectName,
      teamId: parsed.data.teamId ?? null,
      target: parsed.data.target,
      files,
    });

    return Response.json({
      ok: true,
      deployment,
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
