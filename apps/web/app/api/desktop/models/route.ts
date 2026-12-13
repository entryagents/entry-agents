import { requireDesktopAuth } from "@/lib/auth/desktop-token";
import { fetchAvailableLanguageModelsWithContext } from "@/lib/models-with-context";

export async function GET(req: Request) {
  const auth = requireDesktopAuth(req);
  if (!auth) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const models = await fetchAvailableLanguageModelsWithContext();
    return Response.json(
      {
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          contextWindow: m.context_window ?? 200_000,
        })),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to load models" },
      { status: 500 },
    );
  }
}
