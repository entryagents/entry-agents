import { getServerSession } from "@/lib/session/get-server-session";
import { db } from "@/lib/db/client";
import { feedback } from "@/lib/db/schema";
import {
  checkPlanRateLimit,
  getClientIp,
  methodNotAllowedResponse,
  optionsAllowedResponse,
  rateLimitExceededResponse,
} from "@/lib/api-rate-limit";
import { nanoid } from "nanoid";

const ALLOWED_METHODS = ["POST", "OPTIONS"] as const;

export async function POST(req: Request) {
  try {
    const session = await getServerSession();
    const rl = checkPlanRateLimit({
      key: `feedback:${session?.user?.id ?? getClientIp(req)}`,
      tier: session?.user?.id ? "free" : "anonymous",
    });
    if (!rl.allowed) {
      return rateLimitExceededResponse(rl);
    }

    const body = await req.json();
    const { category, sentiment, title, message } = body;

    if (!message || typeof message !== "string" || !message.trim()) {
      return Response.json(
        { error: "Message is required" },
        { status: 400, headers: rl.headers },
      );
    }

    const id = "fb_" + nanoid(16);
    await db.insert(feedback).values({
      id,
      userId: session?.user?.id ?? null,
      userEmail: session?.user?.email ?? null,
      userName: session?.user?.name ?? session?.user?.username ?? null,
      category: category ?? "general",
      sentiment: sentiment ?? "good",
      title: title ? String(title).slice(0, 200) : null,
      message: String(message).slice(0, 5000),
      status: "new",
    });

    return Response.json({ success: true, id }, { headers: rl.headers });
  } catch (error) {
    console.error("[api/feedback] Error submitting feedback:", error);
    return Response.json(
      { error: "Failed to submit feedback" },
      { status: 500 },
    );
  }
}

export function OPTIONS() {
  return optionsAllowedResponse(ALLOWED_METHODS);
}

export function GET() {
  return methodNotAllowedResponse(ALLOWED_METHODS);
}
export const PUT = GET;
export const PATCH = GET;
export const DELETE = GET;
