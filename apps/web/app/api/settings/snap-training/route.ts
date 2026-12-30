import { getServerSession } from "@/lib/session/get-server-session";
import { getAuthBaseURLFallback } from "@/lib/auth/host-config";
import { SNAP_TRAINING_CONSENT } from "@/lib/model-routing/snap-runtime-config";
import {
  exportOwnSnapTrainingPage,
  getOwnSnapTrainingStatus,
  setOwnSnapTrainingConsent,
} from "@/lib/model-routing/snap-training-store";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers });
}
export async function GET(req: Request) {
  const session = await getServerSession();
  if (!session?.user) return reply({ error: "Not authenticated" }, 401);
  try {
    const search = new URL(req.url).searchParams;
    if (search.has("export")) {
      const page = search.get("page") ?? "0";
      if (search.get("export") !== "1" || !/^[0-9]$/.test(page))
        return reply({ error: "Invalid page" }, 400);
      const result = await exportOwnSnapTrainingPage(
        session.user.id,
        Number(page),
      );
      return result ? reply(result) : reply({ error: "Not found" }, 404);
    }
    const status = await getOwnSnapTrainingStatus(session.user.id);
    return status
      ? reply({
          accountId: session.user.id,
          revision: SNAP_TRAINING_CONSENT,
          ...status,
        })
      : reply({ error: "Not found" }, 404);
  } catch {
    return reply({ error: "Unavailable" }, 503);
  }
}
export async function PATCH(req: Request) {
  const session = await getServerSession();
  if (!session?.user) return reply({ error: "Not authenticated" }, 401);
  try {
    const base = getAuthBaseURLFallback();
    if (
      !base ||
      req.headers.get("origin") !== new URL(base).origin ||
      req.headers.get("sec-fetch-site") === "cross-site"
    )
      return reply({ error: "Invalid origin" }, 403);
  } catch {
    return reply({ error: "Invalid origin" }, 403);
  }
  if (
    !req.headers
      .get("content-type")
      ?.toLowerCase()
      .startsWith("application/json") ||
    !req.body
  )
    return reply({ error: "Explicit training consent revision required" }, 400);
  const reader = req.body.getReader();
  let body: unknown;
  try {
    let length = 0;
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > 1024) {
        await reader.cancel().catch(() => {});
        return reply({ error: "Invalid body" }, 400);
      }
      text += decoder.decode(next.value, { stream: true });
    }
    body = JSON.parse(text + decoder.decode());
  } catch {
    return reply({ error: "Invalid body" }, 400);
  } finally {
    reader.releaseLock();
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !("trainingConsent" in body) ||
    (body.trainingConsent !== SNAP_TRAINING_CONSENT &&
      body.trainingConsent !== "disabled")
  )
    return reply({ error: "Explicit training consent revision required" }, 400);
  const enabled = body.trainingConsent === SNAP_TRAINING_CONSENT;
  try {
    if (!(await setOwnSnapTrainingConsent(session.user.id, enabled)))
      return reply({ error: "Not found" }, 404);
    return reply({
      accountId: session.user.id,
      revision: SNAP_TRAINING_CONSENT,
      enabled,
    });
  } catch {
    return reply({ error: "Unavailable" }, 503);
  }
}
