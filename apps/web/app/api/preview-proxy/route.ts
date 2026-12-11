import { NextResponse } from "next/server";
import { classifyEmbedding, injectBridge } from "@/lib/preview/inject-bridge";
import { resolveAndAssertPublic } from "@/lib/mcp/url-safety";
import { getServerSession } from "@/lib/session/get-server-session";

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

function parseTarget(raw: string | null): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Preview inspector proxy. `?url=` returns the page HTML with the inspector
 * bridge injected; `?url=&probe=1` reports whether the page can be embedded.
 * Only public hosts are reachable and a signed-in session is required.
 */
export async function GET(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = new URL(req.url).searchParams;
  const target = parseTarget(params.get("url"));
  if (!target) {
    return NextResponse.json({ error: "Invalid url" }, { status: 400 });
  }

  try {
    await resolveAndAssertPublic(target.toString());
  } catch {
    return NextResponse.json(
      { error: "That address is not reachable from here" },
      { status: 400 },
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        accept: "text/html,*/*;q=0.8",
        "user-agent": "EntryPreview/1.0",
      },
    });
  } catch {
    if (params.get("probe") === "1") {
      return NextResponse.json({
        ok: false,
        status: 0,
        embeddable: false,
        reason: "Could not reach this site",
      });
    }
    return NextResponse.json(
      { error: "Could not reach this site" },
      { status: 502 },
    );
  }

  if (params.get("probe") === "1") {
    void upstream.body?.cancel();
    return NextResponse.json(
      classifyEmbedding(upstream.status, upstream.headers),
    );
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  if (!contentType.includes("text/html")) {
    return NextResponse.json(
      { error: "Only HTML pages can be inspected" },
      { status: 415 },
    );
  }

  const html = await upstream.text();
  if (html.length > MAX_HTML_BYTES) {
    return NextResponse.json({ error: "Page too large" }, { status: 413 });
  }

  return new Response(injectBridge(html, upstream.url || target.toString()), {
    status: upstream.status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
