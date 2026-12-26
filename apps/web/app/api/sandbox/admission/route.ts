import {
  requireAuthenticatedUser,
  requireOwnedSession,
} from "@/app/api/sessions/_lib/session-context";
import {
  cancelSandboxAdmission,
  getSandboxAdmissionBySessionId,
} from "@/lib/db/sandbox-admissions";
import { checkRateLimit, rateLimitKey } from "@/lib/rate-limit";
import { clearSessionSandboxProvisioningRunIdIfOwned } from "@/lib/db/sessions";

export async function GET(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;
  const sessionId = new URL(req.url).searchParams.get("sessionId");
  if (!sessionId)
    return Response.json({ error: "Missing sessionId" }, { status: 400 });
  const owner = await requireOwnedSession({ userId: auth.userId, sessionId });
  if (!owner.ok) return owner.response;
  const limited = await checkRateLimit({
    key: rateLimitKey(["sandbox-admission-status", auth.userId]),
    limit: 60,
    windowMs: 60_000,
  });
  if (limited) return limited;
  return Response.json({
    admission: await getSandboxAdmissionBySessionId({
      userId: auth.userId,
      sessionId,
    }),
  });
}

export async function DELETE(req: Request) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;
  let body: { sessionId?: string; queueId?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body.sessionId || !body.queueId)
    return Response.json(
      { error: "Missing sessionId or queueId" },
      { status: 400 },
    );
  const owner = await requireOwnedSession({
    userId: auth.userId,
    sessionId: body.sessionId,
  });
  if (!owner.ok) return owner.response;
  const limited = await checkRateLimit({
    key: rateLimitKey(["sandbox-admission-cancel", auth.userId]),
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) return limited;
  const cancelled = await cancelSandboxAdmission({
    userId: auth.userId,
    sessionId: body.sessionId,
    queueId: body.queueId,
  });
  if (cancelled && owner.sessionRecord.sandboxProvisioningRunId) {
    await clearSessionSandboxProvisioningRunIdIfOwned(
      body.sessionId,
      owner.sessionRecord.sandboxProvisioningRunId,
    );
  }
  return Response.json(
    cancelled
      ? { cancelled: true }
      : {
          cancelled: false,
          error:
            "Request is no longer waiting; an in-flight allocation cannot be blindly removed.",
        },
    { status: cancelled ? 200 : 409 },
  );
}
