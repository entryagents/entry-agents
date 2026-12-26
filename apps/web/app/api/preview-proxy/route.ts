import { NextResponse } from "next/server";
import { getServerSession } from "@/lib/session/get-server-session";

/**
 * Retired legacy inspector endpoint. Rendering arbitrary remote HTML at the
 * authenticated Entry application origin is unsafe, and a public-host check
 * before a redirect-following fetch does not pin its destination.
 *
 * The current workspace preview/browser does not consume this endpoint.
 * Reintroduce external inspection only with an isolated, credential-free
 * origin and an egress boundary that validates and pins every redirect.
 */
export async function GET() {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json(
    {
      error: "Legacy external HTML inspection is no longer available",
      code: "PREVIEW_PROXY_RETIRED",
      action: "Use the workspace preview or sandbox browser",
    },
    {
      status: 410,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}
