import { getServerSession } from "@/lib/session/get-server-session";
import { resolveUserImageModelSettings } from "@/lib/media/image-user-access";
import { writePreferredImageModelId } from "@/lib/media/image-model-policy-store";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

export async function GET() {
  const session = await getServerSession();
  const userId = session?.user?.id;
  if (!userId)
    return Response.json(
      { error: "Not authenticated" },
      { status: 401, headers },
    );
  try {
    return Response.json(await resolveUserImageModelSettings(userId), {
      headers,
    });
  } catch {
    return Response.json(
      { error: "Image settings unavailable." },
      { status: 503, headers },
    );
  }
}

export async function PATCH(req: Request) {
  const session = await getServerSession();
  const userId = session?.user?.id;
  if (!userId)
    return Response.json(
      { error: "Not authenticated" },
      { status: 401, headers },
    );
  let modelId: unknown;
  try {
    const body: unknown = await req.json();
    if (!body || typeof body !== "object" || !("modelId" in body))
      throw new Error("bad body");
    modelId = body.modelId;
  } catch {
    return Response.json(
      { error: "Invalid image model." },
      { status: 400, headers },
    );
  }
  if (
    modelId !== null &&
    (typeof modelId !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(modelId))
  )
    return Response.json(
      { error: "Invalid image model." },
      { status: 400, headers },
    );
  try {
    // Clearing a stale preference is intentionally allowed during a
    // catalog outage or pause. Any non-null selection must be currently entitled
    // and executable, so staging cannot disable a working legacy provider.
    if (modelId !== null) {
      const settings = await resolveUserImageModelSettings(userId);
      if (!settings.catalogAvailable)
        return Response.json(
          { error: "Image catalog unavailable." },
          { status: 503, headers },
        );
      if (!settings.runtimeEnabled)
        return Response.json(
          { error: "Gateway image generation paused." },
          { status: 503, headers },
        );
      if (!settings.eligibleModels.some((model) => model.id === modelId))
        return Response.json(
          { error: "This image model is not available on your plan." },
          { status: 403, headers },
        );
    }
    await writePreferredImageModelId(userId, modelId as string | null);
    return Response.json({ modelId }, { headers });
  } catch {
    return Response.json(
      { error: "Could not save the image model." },
      { status: 503, headers },
    );
  }
}
