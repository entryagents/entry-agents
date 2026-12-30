import { getServerSession } from "@/lib/session/get-server-session";
import { getAuthBaseURLFallback } from "@/lib/auth/host-config";
import {
  getSnapPilotConsent,
  setSnapPilotConsent,
} from "@/lib/model-routing/snap-runtime-store";
import { SNAP_PILOT_CONSENT } from "@/lib/model-routing/snap-runtime-config";

const disclosure =
  "Optional admin-only Snap shadow pilot. Sends only task-length category, fixed task hints, balance band and coarse usage-window percentages to the managed decision Gateway. No raw prompt, customer charge, route change or training use. Operational request/result retained up to 30 days plus scheduled cleanup. Revocation prevents future dispatches, not already authorized in-flight requests.";
const responseHeaders = { "Cache-Control": "no-store" };

export async function GET() {
  const session = await getServerSession();
  if (!session?.user)
    return Response.json(
      { error: "Not authenticated" },
      { status: 401, headers: responseHeaders },
    );
  try {
    return Response.json(
      {
        consentRevision: SNAP_PILOT_CONSENT,
        enabled: await getSnapPilotConsent(session.user.id),
        disclosure,
      },
      { headers: responseHeaders },
    );
  } catch {
    return Response.json(
      { error: "Pilot unavailable" },
      { status: 503, headers: responseHeaders },
    );
  }
}

async function readConsentBody(req: Request): Promise<unknown> {
  if (
    !req.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json") ||
    !req.body
  )
    return null;
  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > 1024) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(next.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function PATCH(req: Request) {
  const session = await getServerSession();
  if (!session?.user)
    return Response.json(
      { error: "Not authenticated" },
      { status: 401, headers: responseHeaders },
    );
  try {
    const base = getAuthBaseURLFallback();
    if (
      !base ||
      req.headers.get("origin") !== new URL(base).origin ||
      req.headers.get("sec-fetch-site") === "cross-site"
    )
      throw new Error("origin");
  } catch {
    return Response.json(
      { error: "Invalid origin" },
      { status: 403, headers: responseHeaders },
    );
  }
  const body = await readConsentBody(req);
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !("consent" in body) ||
    (body.consent !== SNAP_PILOT_CONSENT && body.consent !== "disabled")
  )
    return Response.json(
      { error: "Explicit consent revision required" },
      { status: 400, headers: responseHeaders },
    );
  const enabled = body.consent === SNAP_PILOT_CONSENT;
  try {
    if (!(await setSnapPilotConsent(session.user.id, enabled))) {
      return Response.json(
        { error: "Pilot not available" },
        { status: 403, headers: responseHeaders },
      );
    }
  } catch {
    return Response.json(
      { error: "Pilot unavailable" },
      { status: 503, headers: responseHeaders },
    );
  }
  return Response.json(
    { consentRevision: SNAP_PILOT_CONSENT, enabled, disclosure },
    { headers: responseHeaders },
  );
}
