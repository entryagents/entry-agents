import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";

export type ProviderHealthStatus =
  | "ok"
  | "out_of_credits"
  | "auth_error"
  | "rate_limited"
  | "error"
  | "unconfigured";

export interface ProviderHealthCheck {
  id: string;
  name: string;
  status: ProviderHealthStatus;
  httpStatus: number | null;
  latencyMs: number | null;
  detail: string | null;
  balanceUsd?: number | null;
}

const PROBE_TIMEOUT_MS = 6000;

function classifyResponse(
  httpStatus: number,
  bodyText: string,
): { status: ProviderHealthStatus; detail: string | null } {
  const lower = bodyText.toLowerCase();
  const isOutOfCredits =
    httpStatus === 402 ||
    lower.includes("insufficient credits") ||
    lower.includes("insufficient_quota") ||
    lower.includes("credit balance is too low") ||
    lower.includes("exceeded your current quota") ||
    lower.includes("out of credits");

  if (isOutOfCredits) {
    return {
      status: "out_of_credits",
      detail:
        extractShortError(bodyText) || `HTTP ${httpStatus}: out of credits`,
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      status: "auth_error",
      detail:
        extractShortError(bodyText) ||
        `HTTP ${httpStatus}: invalid credentials`,
    };
  }
  if (httpStatus === 429) {
    return {
      status: "rate_limited",
      detail: extractShortError(bodyText) || "HTTP 429: rate limited",
    };
  }
  if (httpStatus >= 200 && httpStatus < 300) {
    return { status: "ok", detail: null };
  }
  return {
    status: "error",
    detail: extractShortError(bodyText) || `HTTP ${httpStatus}`,
  };
}

function extractShortError(bodyText: string): string | null {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail.trim().slice(0, 140);
    }
    const err = parsed.error;
    if (typeof err === "string" && err.trim()) {
      return err.trim().slice(0, 140);
    }
    if (err && typeof err === "object" && "message" in err) {
      const msg = (err as { message?: unknown }).message;
      if (typeof msg === "string" && msg.trim()) {
        return msg.trim().slice(0, 140);
      }
    }
  } catch {
    // non-JSON body
  }
  const clean = bodyText.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 140) : null;
}

async function runProbe(
  id: string,
  name: string,
  configured: boolean,
  fetcher: (signal: AbortSignal) => Promise<Response>,
  parseBalance?: (bodyText: string) => number | null,
): Promise<ProviderHealthCheck> {
  if (!configured) {
    return {
      id,
      name,
      status: "unconfigured",
      httpStatus: null,
      latencyMs: null,
      detail: "Not configured",
    };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetcher(controller.signal);
    const bodyText = await res.text();
    const latencyMs = Date.now() - startedAt;
    const { status, detail } = classifyResponse(res.status, bodyText);
    const balanceUsd =
      status === "ok" && parseBalance ? parseBalance(bodyText) : null;
    return {
      id,
      name,
      status,
      httpStatus: res.status,
      latencyMs,
      detail,
      ...(balanceUsd !== null ? { balanceUsd } : {}),
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      id,
      name,
      status: "error",
      httpStatus: null,
      latencyMs,
      detail: isAbort
        ? `Timed out after ${PROBE_TIMEOUT_MS / 1000}s`
        : err instanceof Error
          ? err.message.slice(0, 140)
          : "Network error",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function GET() {
  const session = await getServerSession();
  const isAdmin = session?.user?.id
    ? await isUserAdmin(session.user.id).catch(() => false)
    : false;
  if (!isAdmin) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const gatewayBase = process.env.GATEWAY_BASE_URL?.trim();
  const gatewayKey = process.env.GATEWAY_API_KEY?.trim();
  const openrouterKey = process.env.OPENROUTER_API_KEY?.trim();
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  const geminiKey =
    process.env.GEMINI_API_KEY?.trim() ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();

  const checks = await Promise.all([
    runProbe(
      "gateway",
      "AI Gateway",
      Boolean(gatewayBase && gatewayKey),
      (signal) =>
        fetch(`${gatewayBase!.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${gatewayKey}`,
          },
          body: JSON.stringify({
            model: "deepseek-v4.1-flash",
            messages: [{ role: "user", content: "ok" }],
            max_tokens: 1,
          }),
          signal,
        }),
    ),
    runProbe(
      "openrouter",
      "OpenRouter",
      Boolean(openrouterKey),
      (signal) =>
        fetch("https://openrouter.ai/api/v1/credits", {
          headers: { Authorization: `Bearer ${openrouterKey}` },
          signal,
        }),
      (bodyText) => {
        try {
          const parsed = JSON.parse(bodyText) as {
            data?: { total_credits?: number; total_usage?: number };
          };
          const total = parsed.data?.total_credits;
          const used = parsed.data?.total_usage;
          if (typeof total === "number" && typeof used === "number") {
            return Math.max(0, total - used);
          }
        } catch {
          // ignore
        }
        return null;
      },
    ),
    runProbe("anthropic", "Anthropic", Boolean(anthropicKey), (signal) =>
      fetch("https://api.anthropic.com/v1/models", {
        headers: {
          "x-api-key": anthropicKey!,
          "anthropic-version": "2023-06-01",
        },
        signal,
      }),
    ),
    runProbe("openai", "OpenAI", Boolean(openaiKey), (signal) =>
      fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${openaiKey}` },
        signal,
      }),
    ),
    runProbe("gemini", "Google Gemini", Boolean(geminiKey), (signal) =>
      fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey!)}`,
        { signal },
      ),
    ),
  ]);

  return Response.json(
    {
      checkedAt: new Date().toISOString(),
      providers: checks.filter((c) => c.status !== "unconfigured"),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
