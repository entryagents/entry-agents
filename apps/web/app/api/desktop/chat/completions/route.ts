import { requireDesktopAuth } from "@/lib/auth/desktop-token";

export const maxDuration = 300;

export async function POST(req: Request) {
  const auth = requireDesktopAuth(req);
  if (!auth) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const baseUrl = process.env.GATEWAY_BASE_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.GATEWAY_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    return Response.json(
      { error: "Entry AI Gateway is not configured on the server" },
      { status: 503 },
    );
  }

  const body = await req.text();
  const upstream = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-Entry-User-Id": auth.userId,
      "X-Entry-Client": "desktop",
    },
    body,
    signal: req.signal,
  });

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => upstream.statusText);
    return Response.json(
      { error: errText.slice(0, 400) || "Gateway request failed" },
      { status: upstream.status },
    );
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type":
        upstream.headers.get("content-type") ?? "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
    },
  });
}
