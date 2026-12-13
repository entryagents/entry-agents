import { NextResponse } from "next/server";
import {
  listComposioToolkitTools,
  scrubSecretsFromText,
} from "@/lib/composio/client";
import { getServerSession } from "@/lib/session/get-server-session";

export async function GET(
  _req: Request,
  context: { params: Promise<{ slug: string }> },
) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { slug } = await context.params;
  if (!slug?.trim()) {
    return NextResponse.json({ error: "Invalid toolkit" }, { status: 400 });
  }

  try {
    const tools = await listComposioToolkitTools(slug, 50);
    return NextResponse.json({ slug: slug.toLowerCase(), tools });
  } catch (error) {
    const message =
      error instanceof Error
        ? scrubSecretsFromText(error.message)
        : "Failed to load toolkit tools";
    return NextResponse.json({ error: message, tools: [] }, { status: 500 });
  }
}
