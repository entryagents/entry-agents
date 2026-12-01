import { checkRateLimit, rateLimitKey } from "@/lib/rate-limit";
import { getServerSession } from "@/lib/session/get-server-session";

interface TtsRequestBody {
  text: string;
  model?: string;
}

const DEFAULT_TTS_MODEL = "aura-2-thalia-en";
const MAX_TTS_CHARS = 2_000;

/**
 * Streams real-time audio from Deepgram Aura-2 Text-to-Speech
 * (https://developers.deepgram.com/docs/streaming-text-to-speech).
 */
export async function POST(req: Request) {
  const session = await getServerSession();
  if (!session?.user) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }

  const limited = await checkRateLimit({
    key: rateLimitKey(["tts", session.user.id]),
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) {
    return limited;
  }

  const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
  if (!apiKey) {
    return Response.json(
      { error: "Text-to-speech is not configured (missing DEEPGRAM_API_KEY)." },
      { status: 503 },
    );
  }

  let body: TtsRequestBody;
  try {
    body = (await req.json()) as TtsRequestBody;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) {
    return Response.json(
      { error: "Missing required field: text" },
      { status: 400 },
    );
  }

  const clippedText = text.slice(0, MAX_TTS_CHARS);
  const model =
    typeof body.model === "string" && /^[a-z0-9-]+$/i.test(body.model)
      ? body.model
      : DEFAULT_TTS_MODEL;

  try {
    const dgResponse = await fetch(
      `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=mp3`,
      {
        method: "POST",
        headers: {
          Authorization: `Token ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: clippedText }),
      },
    );

    if (!dgResponse.ok || !dgResponse.body) {
      const errText = await dgResponse.text().catch(() => "");
      console.error(
        `Deepgram TTS failed (${dgResponse.status}):`,
        errText.slice(0, 300),
      );
      return Response.json({ error: "Text-to-speech failed" }, { status: 502 });
    }

    return new Response(dgResponse.body, {
      status: 200,
      headers: {
        "Content-Type": dgResponse.headers.get("content-type") ?? "audio/mpeg",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Deepgram TTS error:", message);
    return Response.json({ error: "Text-to-speech failed" }, { status: 500 });
  }
}
