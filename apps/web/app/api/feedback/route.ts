import { createHash } from "node:crypto";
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
const IDEMPOTENCY_KEY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

    const key = req.headers.get("Idempotency-Key");
    if (key !== null && !IDEMPOTENCY_KEY.test(key)) {
      return Response.json(
        { error: "Invalid idempotency key" },
        { status: 400, headers: rl.headers },
      );
    }
    const payload = {
      category: category ?? "general",
      sentiment: sentiment ?? "good",
      title: title ? String(title).slice(0, 200) : null,
      message: message.slice(0, 5000),
    };
    const userId = session?.user?.id ?? null;
    // Scope the logical receipt to the authenticated actor and exact stored
    // payload. The primary key arbitrates concurrent retries atomically.
    const id = key
      ? "fb_i_" +
        createHash("sha256")
          .update(
            JSON.stringify([
              "entry-feedback-v1",
              userId,
              key.toLowerCase(),
              payload,
            ]),
          )
          .digest("hex")
      : "fb_" + nanoid(16);
    const insert = db.insert(feedback).values({
      id,
      userId,
      userEmail: session?.user?.email ?? null,
      userName: session?.user?.name ?? session?.user?.username ?? null,
      ...payload,
      status: "new",
    });
    if (key) {
      await insert.onConflictDoNothing({ target: feedback.id });
    } else {
      await insert;
    }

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
