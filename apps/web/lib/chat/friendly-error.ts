/**
 * Central place that decides what error text is safe to show a user in the
 * chat UI.
 *
 * Provider/gateway errors (Opencode Zen, any upstream model API, the
 * Vercel Workflow SDK's transport, plain network failures) can all carry
 * raw response bodies, HTML error pages, stack traces, or vendor-specific
 * text in `error.message`. None of that is safe or useful to show a user
 * verbatim -- it can leak infrastructure details and it's rarely
 * actionable. Every path that can put an error in front of a user must run
 * the error through this function first and use ONLY the returned text.
 *
 * This function never echoes any part of the original error back to the
 * caller -- it only ever returns one of a small, fixed set of friendly
 * strings chosen by classifying the error. That's deliberate: "no matter
 * what the direct error says" should show up, this is the boundary that
 * guarantees it.
 *
 * Used in two places:
 *  - apps/web/app/workflows/chat.ts: as the `onError` for
 *    `result.toUIMessageStream()` (catches in-stream model/tool errors)
 *    and to sanitize the error re-thrown at the end of a failed workflow
 *    run (catches setup/transport-level failures).
 *  - apps/web/app/sessions/[sessionId]/chats/[chatId]/session-chat-content.tsx:
 *    as a last line of defense on the client, in case a raw error ever
 *    reaches `useChat`'s `error` state via a transport-level throw (e.g.
 *    a network failure or a non-2xx HTTP response body) that never went
 *    through the backend mapping above.
 */
/**
 * Marker prefix for errors we deliberately construct ourselves with
 * already-safe, already-friendly text (e.g. the free-tier admin kill
 * switch's "we're at capacity" message, which may include an
 * admin-configured custom reason). toFriendlyChatErrorText strips the
 * marker and returns the remainder verbatim instead of running it through
 * the generic vendor-error classifier below, so these intentional,
 * non-vendor messages don't get swallowed by the catch-all fallback.
 */
export const SAFE_CHAT_ERROR_PREFIX = "__SAFE_CHAT_ERROR__:";

export function toSafeChatError(message: string): Error {
  return new Error(`${SAFE_CHAT_ERROR_PREFIX}${message}`);
}

export const MODEL_PRICING_UNAVAILABLE_NOTICE =
  "Model unavailable: pricing could not be verified. Switch models or try again later.";

export const CONTINUATION_CHECKPOINT_UNCONFIRMED =
  "Continuation assistant checkpoint was not confirmed.";

export const STREAM_METADATA_UNCONFIRMED =
  "Agent step metadata was not confirmed after the UI stream ended.";

/**
 * Stable classification bucket for an error. Extracted out of
 * toFriendlyChatErrorText (2026-08-20) so the same classification can
 * also be used to detect REPEAT failures -- i.e. "this chat has hit this
 * same category of error before" -- without needing a second, separately
 * maintained copy of the substring rules. "aborted" is deliberately
 * excluded from repeat-failure treatment by callers: a user-initiated
 * stop is not a failure pattern worth flagging.
 */
export type ChatErrorCategory =
  | "aborted"
  | "durable_step_lost"
  | "rate_limit"
  | "usage_window"
  | "credit_exhausted"
  | "quota"
  | "auth"
  | "timeout"
  | "network"
  | "provider_unavailable"
  | "tool_failure"
  // Specific buckets added after log reviews. Each one was
  // falling through to "unknown" and showing a generic fallback.
  | "blocked"
  | "model_unavailable"
  | "context_overflow"
  | "invalid_prompt"
  | "invalid_request"
  | "no_output"
  | "workspace"
  | "unknown";

const CATEGORY_MESSAGES: Record<ChatErrorCategory, string> = {
  aborted: "Stopped.",
  durable_step_lost:
    "The run was interrupted before its last step could be confirmed. Review saved progress before continuing.",
  rate_limit: "Too many requests. Try again in a moment.",
  usage_window: "You've reached your usage limit.",
  credit_exhausted: "You're out of credits. Add credits in Settings > Billing.",
  quota: "Model quota reached. Switch models or try again later.",
  auth: "Connection failed. Try again.",
  timeout: "Request timed out. Try again.",
  network: "Connection lost. Try again.",
  provider_unavailable: "Model temporarily unavailable. Try again.",
  tool_failure: "Tool failed. Send a follow-up to retry.",
  blocked: "Message refused by model policy. Reword or switch models.",
  model_unavailable: "Model unavailable. Pick another model and resend.",
  context_overflow: "Context limit reached. Start a new chat or switch models.",
  invalid_prompt: "Previous turn was interrupted. Send a message to continue.",
  invalid_request:
    "The model rejected this request. Try another model or change the request.",

  no_output: "Empty response. Try again or switch models.",
  workspace: "Workspace failed to start. Resend in a moment.",
  unknown: "Interrupted before finishing. Try again.",
};

// Keep one-off messages concise, but do not tell users to blindly repeat a
// failed inference after the same category has already failed in this chat.
// Categories with a concrete recovery path (billing, policy, context limit,
// user stop) retain their existing copy rather than generic retry boilerplate.
const REPEAT_CATEGORY_MESSAGES: Partial<Record<ChatErrorCategory, string>> = {
  unknown:
    "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.",
  provider_unavailable:
    "Model repeatedly unavailable. Switch models or try again later.",
  timeout:
    "Requests keep timing out. Try another model or shorten the request.",
  network:
    "Connection keeps dropping. Try again when the connection is stable.",
  no_output:
    "Model repeatedly returned an empty response. Switch models and resend.",
  invalid_prompt:
    "Conversation recovery keeps failing. Start a new chat in this session.",
  workspace: "Workspace repeatedly failed to start. Try reopening the session.",
};

// These notices were rendered by older deployments and are still present in
// saved chats. Recognize the old copy so hard retry/compaction do not mistake
// error-only history for useful partial assistant work.
const LEGACY_CATEGORY_MESSAGES = [
  "The request was stopped.",
  "The AI provider is receiving too many requests right now. Please wait a moment and try again.",
  "This plan's usage window is full. Entry limits spend over rolling 7-day, 5-hour, and 30-day windows; each refills automatically as older usage ages out. Open Settings > Usage to see exactly when yours resets, or upgrade the plan to raise the ceiling.",
  "This model has hit its usage limit and can't respond right now. Try switching to a different model.",
  "Your account has run out of credits. Please add credits or upgrade your plan in Settings > Billing to continue.",
  "This model has hit its provider quota and can't respond right now. Try switching to a different model in the composer dropdown.",
  "There's a temporary problem connecting to the AI provider. Please try again shortly.",
  "The request took too long and timed out. Please try again.",
  "Connection issue reaching the AI provider. Please check your connection and try again.",
  "The AI provider is temporarily unavailable. Please try again in a moment.",
  "A tool call encountered an execution error. Review the tool output above or send a follow-up to ask the agent to retry.",
  "The model provider refused this message under its content policy, so no reply was generated. That is a refusal at the provider, not a bug -- reword the message, or pick a different model and send it again.",
  "Your selected model isn't available on the gateway right now, so the turn couldn't start. Open Settings > Models, pick a model that works, and resend.",
  "This chat's stored history is no longer in a shape the model accepts -- usually an interrupted or partially-failed previous turn. Send the message again; if it keeps happening, start a new chat from this session.",
  "This conversation exceeded the model's context window even after compaction. Send a follow-up to continue in a fresh context or switch to a larger-context model.",
  "This chat's stored history had an incomplete tool call from an earlier turn. Send your next message to continue cleanly.",
  "The model connected but returned an empty response. Send the message again, or switch to a different model if it repeats.",
  "The sandbox workspace could not be initialized. Entry is switching to a writable workspace path and retrying the session. Resend this message in a moment.",
  "The response was interrupted. Click Retry to continue where you left off, or switch models if the issue persists.",
  "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.",
] as const;
const LEGACY_REPEAT_FAILURE_SUFFIX =
  " This looks like a repeating issue rather than a one-off, so retrying probably won't help -- try switching models, or let us know if it keeps happening.";

const FRIENDLY_ERROR_NOTICES = new Set<string>([
  MODEL_PRICING_UNAVAILABLE_NOTICE,
  ...Object.values(CATEGORY_MESSAGES),
  ...Object.values(REPEAT_CATEGORY_MESSAGES),
  ...LEGACY_CATEGORY_MESSAGES,
  ...LEGACY_CATEGORY_MESSAGES.map(
    (message) => message + LEGACY_REPEAT_FAILURE_SUFFIX,
  ),
]);

/** Classifies a raw error (or a raw error-message string pulled back out
 * of workflowRuns.errorMessage for repeat-failure comparison) into one of
 * a small fixed set of buckets, via the same substring signal used to
 * pick the user-facing text. */
export function classifyChatError(error: unknown): ChatErrorCategory {
  const signal = extractErrorSignal(error);
  // Structured SDK/provider status is more specific than arbitrary words
  // inside an upstream message (e.g. a 404 body mentioning a token limit).
  const typedProviderStatus =
    signal.includes("ai_apicallerror") || signal.includes("provider http ");
  if (typedProviderStatus) {
    const status = readNumericField(error, ["statusCode", "status"]);
    if (status === "404" || signal.includes("provider http 404"))
      return "model_unavailable";
    if (
      status === "401" ||
      status === "403" ||
      signal.includes("provider http 401") ||
      signal.includes("provider http 403")
    )
      return "auth";
  }

  // Workflow spec9 includes "was stopped" and "timeout" as possible
  // explanations for a missing outcome, not as evidence of cancellation.
  // Match this exact diagnostic shape before generic abort/timeout text.
  if (hasLostDurableStepOutcome(error)) {
    return "durable_step_lost";
  }

  if (
    matchesAny(signal, [
      "abort",
      "cancelled",
      "canceled",
      "stopped",
      "premature close",
      "client disconnected",
      "stream closed",
    ])
  ) {
    return "aborted";
  }

  // ---- Specific buckets (first-match-wins; see ChatErrorCategory) ----

  // Provider content refusal (observed: HTTP 451 / type
  // "censorship_blocked" from entry-gateway). Distinct from `quota`:
  // the model did not run out of budget, it declined the content.
  if (
    matchesAny(signal, [
      "censorship",
      "content policy",
      "content you provided",
      "status code 451",
      " 451 ",
      "blocked by the provider",
    ])
  ) {
    return "blocked";
  }

  if (
    matchesAny(signal, [
      "context_length_exceeded",
      "maximum context length",
      "context window",
      "token limit",
      "exceeded the maximum",
      "prompt is too long",
      "too many tokens",
      "input is too long",
    ])
  ) {
    return "context_overflow";
  }

  // Model passed invalid arguments to a tool (AI_InvalidToolInputError) or
  // invoked an unknown tool (AI_NoSuchToolError). Checked BEFORE
  // `invalid_prompt` because Zod schema errors also say "Type validation
  // failed", which must never claim the stored conversation history is broken.
  if (
    matchesAny(signal, [
      "ai_invalidtoolinputerror",
      "invalid input for tool",
      "ai_nosuchtoolerror",
      "no such tool",
    ])
  ) {
    return "tool_failure";
  }

  // The conversation replayed into convertToModelMessages no longer
  // satisfies the ModelMessage[] schema -- an interrupted/partial turn,
  // or a tool result carrying a type the schema rejects (a Date).
  if (
    matchesAny(signal, [
      "invalid prompt",
      "modelmessage",
      "messages do not match",
      "type validation failed",
      "missing tool results",
      "ai_missingtoolresultserror",
    ])
  ) {
    return "invalid_prompt";
  }

  // Gateway has no route for the requested model (observed: "No
  // openai-chat route is configured for qwen3.8-flash" -> 404).
  if (
    matchesAny(signal, [
      "route is configured for",
      "no such model",
      "model not found",
      "is not a valid model",
      "unknown model",
      "model is unavailable",
      "model unavailable",
      "unavailable for free",
      "provider http 404",
    ]) ||
    (signal.includes("ai_apicallerror") &&
      readNumericField(error, ["statusCode", "status"]) === "404")
  ) {
    return "model_unavailable";
  }

  if (
    matchesAny(signal, [
      "provider http 400",
      "provider http 422",
      "invalid_request_error",
    ]) ||
    (signal.includes("ai_apicallerror") &&
      ["400", "422"].includes(
        readNumericField(error, ["statusCode", "status"]),
      ))
  ) {
    return "invalid_request";
  }

  // Stream ended without producing a single token.
  if (
    matchesAny(signal, [
      "no output generated",
      "ai_nooutputgeneratederror",
      "nooutputgeneratederror",
      "no output",
      "agent stream finished without a response message",
      "no response message",
      "empty response",
    ])
  ) {
    return "no_output";
  }

  // Workspace unreachable. Checked BEFORE `auth` because a scoped Boat key
  // rejects calls with 403 "api_key_action_forbidden", which would
  // otherwise be reported as an AI-provider auth problem -- the wrong
  // subsystem entirely.
  if (
    matchesAny(signal, [
      "sandbox not initialized",
      "workspace for this session is still starting",
      "workspace is not reachable",
      "api_key_action_forbidden",
      "api_key_expired",
      "boat api error",
      "cannot perform sandbox",
      "sandbox.resume",
      "boAt_configuration",
      "boat_api_key is not set",
      "failed to initialize workspace",
      "failed to prepare workspace",
      "root-owned",
      "unprivileged user",
      "not writable",
      "mkdir -p '/workspace",
      '"/workspace"',
    ])
  ) {
    return "workspace";
  }

  if (
    matchesAny(signal, [
      "429",
      "rate limit",
      "rate-limit",
      "ratelimit",
      "too many requests",
    ])
  ) {
    return "rate_limit";
  }

  // Rolling usage windows (weekly / 5-hour / 30-day). Classified before
  // `quota` because those messages say "usage" too but the recovery is
  // different: wait for the window to age out or raise the plan, not
  // "switch models". Seen in production when the wrapper defeated the
  // SAFE_CHAT_ERROR path.
  if (
    matchesAny(signal, [
      "usage window",
      "window is full",
      "rolling 7 days",
      "rolling 7-day",
      "per rolling",
      "weekly usage",
      "30-day window",
      "30 days",
      "5-hour",
      "5 hour window",
    ])
  ) {
    return "usage_window";
  }

  if (
    matchesAny(signal, [
      "insufficient balance",
      "insufficient funds",
      "credit balance",
      "out of credits",
      "out of credit",
      "credit limit",
      "credits exhausted",
      "credit_exhausted",
      "billing exhausted",
      "402",
      "payment required",
      "not enough credits",
      "credit deficit",
    ])
  ) {
    return "credit_exhausted";
  }

  if (
    matchesAny(signal, [
      "usage limit",
      "monthly usage",
      "quota",
      "rate limit reached for organization",
      "quota exceeded",
    ])
  ) {
    return "quota";
  }

  if (
    matchesAny(signal, [
      "tool execution failed",
      "tool call error",
      "tool execution error",
      "failed to execute tool",
      "bash tool failed",
      "tool execution rejected",
    ])
  ) {
    return "tool_failure";
  }

  if (
    matchesAny(signal, [
      "401",
      "403",
      "unauthorized",
      "forbidden",
      "authentication",
      "invalid api key",
      "invalid_api_key",
      "permission denied",
    ])
  ) {
    return "auth";
  }

  if (matchesAny(signal, ["timeout", "timed out", "etimedout"])) {
    return "timeout";
  }

  if (
    matchesAny(signal, [
      "fetch failed",
      "failed to fetch",
      "econnreset",
      "econnrefused",
      "enotfound",
      "socket hang up",
      "network",
      "connection closed",
      "stream closed",
      "stream terminated",
      "unterminated",
      "premature close",
      "unexpected end of json",
      "broken pipe",
    ])
  ) {
    return "network";
  }

  if (
    matchesAny(signal, [
      "500",
      "502",
      "503",
      "504",
      "bad gateway",
      "service unavailable",
      "internal server error",
      // Gateway circuit-breaker rejections (status 0 = no upstream response).
      "circuit",
      // Provider overload shapes seen from entry-gateway and vendors.
      "overloaded",
      "overloaded_error",
      "temporarily at capacity",
      "no healthy upstream",
    ])
  ) {
    return "provider_unavailable";
  }

  return "unknown";
}

/** Count the already-bounded recent runs in descending time order. A successful
 * turn is a barrier for all categories; only provider unavailability is model-scoped.
 */
export function countRecentFailureRows(
  rows: readonly {
    status: string;
    errorMessage: string | null;
    modelId: string | null;
  }[],
  category: ChatErrorCategory,
  modelId?: string | null,
): number {
  if (category === "provider_unavailable" && !modelId?.trim()) return 0;

  let count = 0;
  for (const row of rows) {
    if (row.status === "completed") break;
    if (category === "provider_unavailable" && row.modelId !== modelId) {
      continue;
    }
    if (
      row.status === "failed" &&
      row.errorMessage &&
      classifyChatError(row.errorMessage) === category
    ) {
      count++;
    }
  }
  return count;
}

/**
 * @param isRepeatFailure Selects a recovery hint when this category has
 * recently failed in the same chat. Billing/stop/policy messages remain
 * unchanged. No original provider error text is returned.
 */
export function toFriendlyChatErrorText(
  error: unknown,
  isRepeatFailure = false,
): string {
  const safeMessage = extractSafeChatError(error);
  if (safeMessage !== null) {
    return safeMessage;
  }

  // A client may receive the already-sanitized server failure. Preserve
  // an exact allowlisted notice instead of classifying its friendly text
  // again and accidentally erasing its recovery hint.
  const knownText =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (isFriendlyChatErrorText(knownText)) {
    return knownText.trim();
  }

  const category = classifyChatError(error);
  const base = CATEGORY_MESSAGES[category];

  // Diagnostics breadcrumb for the residual "unknown" category only: the
  // signal goes to the console (the same user's own surface) and never into
  // the chat text, per the boundary above.
  if (category === "unknown") {
    console.error(
      "[chat-error] unclassified error left as `unknown`:",
      extractErrorSignal(error).slice(0, 300),
    );
  }

  return isRepeatFailure ? (REPEAT_CATEGORY_MESSAGES[category] ?? base) : base;
}

/**
 * Find an intentionally-safe message (see SAFE_CHAT_ERROR_PREFIX) anywhere
 * in an error, not only at position 0.
 *
 * The Workflow SDK wraps step failures before they reach the caller, so the
 * real message arrives as
 *
 *   FatalError: Step ".../resolveChatModelRuntime" failed after 3 retries:
 *   __SAFE_CHAT_ERROR__:Your Entry plan's weekly usage window is full ...
 *
 * The old `message.startsWith(marker)` check therefore never matched a
 * wrapped error, the text fell through to the `unknown` bucket, and the user
 * was shown "Something went wrong while generating a response" while the
 * precise, actionable reason (a specific exhausted usage window) sat right
 * there in the message. Observed in production 2026-09-25.
 *
 * Walks the `cause` chain as well, because the SDK also re-throws the
 * original as `error.cause`.
 */
function extractSafeChatError(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; current != null && depth < 6; depth++) {
    if (typeof current === "object") {
      if (seen.has(current)) return null;
      seen.add(current);
    }

    const text =
      typeof current === "string"
        ? current
        : current instanceof Error
          ? current.message
          : null;

    if (text) {
      const index = text.indexOf(SAFE_CHAT_ERROR_PREFIX);
      if (index !== -1) {
        const payload = text
          .slice(index + SAFE_CHAT_ERROR_PREFIX.length)
          .trim();
        if (payload.length > 0) {
          return payload;
        }
      }
    }

    if (typeof current !== "object" || current === null) {
      return null;
    }
    current = (current as { cause?: unknown }).cause;
  }

  return null;
}

/** Reduces any thrown value to a lowercased classification signal. Never
 * returned to a caller -- used only for internal substring matching. */
function extractErrorSignal(error: unknown): string {
  if (error == null) {
    return "";
  }

  if (typeof error === "string") {
    return error.toLowerCase();
  }

  if (error instanceof Error) {
    const name = error.name ?? "";
    const message = error.message ?? "";
    const statusLike = readNumericField(error, ["statusCode", "status"]);
    return `${name} ${message} ${statusLike}`.toLowerCase();
  }

  try {
    return JSON.stringify(error).toLowerCase();
  } catch {
    return "";
  }
}

function hasLostDurableStepOutcome(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending = [error];
  while (pending.length > 0 && seen.size < 8) {
    const current = pending.shift();
    if (current == null || seen.has(current)) continue;
    seen.add(current);
    const message =
      typeof current === "string"
        ? current
        : typeof current === "object"
          ? (current as { message?: unknown }).message
          : undefined;
    if (
      typeof message === "string" &&
      (message.trim() === CATEGORY_MESSAGES.durable_step_lost ||
        message.trim() === STREAM_METADATA_UNCONFIRMED ||
        message.trim() === CONTINUATION_CHECKPOINT_UNCONFIRMED)
    ) {
      return true;
    }
    const signal = extractErrorSignal(current);
    if (
      signal.includes("step") &&
      signal.includes("exceeded max retries") &&
      signal.includes("never recorded a result")
    ) {
      return true;
    }
    if (typeof current === "object") {
      const wrapped = current as { cause?: unknown; lastError?: unknown };
      pending.push(wrapped.cause, wrapped.lastError);
    }
  }
  return false;
}

function readNumericField(value: unknown, keys: string[]): string {
  if (typeof value !== "object" || value === null) {
    return "";
  }
  for (const key of keys) {
    const candidate = (value as Record<string, unknown>)[key];
    if (typeof candidate === "number") {
      return String(candidate);
    }
  }
  return "";
}

function matchesAny(haystack: string, needles: string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * Raw, unsanitized error text for SERVER-SIDE-ONLY diagnostic storage
 * (currently: workflowRuns.errorMessage). NEVER pass this to a client or
 * chat UI -- it deliberately includes the same info toFriendlyChatErrorText
 * strips out (vendor message + first stack line) specifically so admins
 * can root-cause a failure after Vercel's runtime-log retention window
 * (as short as ~1hr on Hobby) has expired. Added 2026-08-20 after a real
 * incident where a repeatedly-failing turn's actual cause was permanently
 * unrecoverable once the log window passed, even though the failure was
 * clearly deterministic (same error on every retry).
 */
export function serializeErrorForDiagnostics(
  error: unknown,
  maxLen = 4000,
): string {
  let text: string;
  if (error instanceof Error) {
    const firstStackLine = error.stack?.split("\n")[1]?.trim();
    text = [
      `${error.name}: ${error.message}`,
      readNumericField(error, ["statusCode", "status"])
        ? `http_status: ${readNumericField(error, ["statusCode", "status"])}`
        : undefined,
      error.cause instanceof Error
        ? `cause: ${error.cause.name}: ${error.cause.message}`
        : undefined,
      error.cause instanceof Error &&
      readNumericField(error.cause, ["statusCode", "status"])
        ? `cause_http_status: ${readNumericField(error.cause, ["statusCode", "status"])}`
        : undefined,
      firstStackLine,
    ]
      .filter(Boolean)
      .join(" | ");
  } else {
    try {
      text = JSON.stringify(error);
    } catch {
      text = String(error);
    }
  }
  return text.slice(0, maxLen);
}

/**
 * True when the given text is one of the fixed friendly error strings
 * this module produces (including known legacy notices). Used by the client's hard-retry flow to distinguish an
 * assistant message that is ONLY an error notice -- e.g. the workflow's
 * setup-error message persisted when a turn dies before producing any
 * real output, which has nothing worth continuing from -- from a real
 * partial response the agent should pick up from instead of
 * regenerating.
 *
 * Admin-configured SAFE_CHAT_ERROR custom messages won't match; for
 * those, callers keep their default (regenerate) behavior, which is
 * safe: at worst we re-run a turn that produced nothing but an error
 * notice.
 */
export function isFriendlyChatErrorText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return FRIENDLY_ERROR_NOTICES.has(trimmed);
}

/** Recover category from the exact safe display copy, rather than asking the
 * raw-error classifier to reinterpret sanitized prose. Legacy exact notices
 * keep their existing classifier; arbitrary text cannot become a status. */
export function getFriendlyChatErrorCategory(
  text: string,
): ChatErrorCategory | null {
  const trimmed = text.trim();
  if (!isFriendlyChatErrorText(trimmed)) return null;
  for (const category of Object.keys(
    CATEGORY_MESSAGES,
  ) as ChatErrorCategory[]) {
    if (
      CATEGORY_MESSAGES[category] === trimmed ||
      REPEAT_CATEGORY_MESSAGES[category] === trimmed
    )
      return category;
  }
  return classifyChatError(trimmed);
}

/**
 * Formats `AI_InvalidToolInputError` / `AI_NoSuchToolError` into a concise,
 * secret-free, actionable validation hint for the model so it can self-correct
 * on the next step instead of repeating an identical broken call after seeing
 * only "Tool failed. Send a follow-up to retry.".
 *
 * Returns `null` for all non-tool-schema errors so upstream/provider failures
 * continue going through `toFriendlyChatErrorText()`.
 */
const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;
const SAFE_FIELD_NAME_RE = /^[a-zA-Z0-9_.[\]-]{1,48}$/;

interface ZodLikeIssue {
  code?: unknown;
  path?: unknown;
  message?: unknown;
}

function extractSafeHintsFromIssues(issues: unknown[]): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  const addHint = (hint: string) => {
    if (!seen.has(hint) && hints.length < 4) {
      seen.add(hint);
      hints.push(hint);
    }
  };

  for (const rawIssue of issues) {
    if (!rawIssue || typeof rawIssue !== "object") {
      continue;
    }
    const issue = rawIssue as ZodLikeIssue;
    if (Array.isArray(issue.path) && issue.path.length > 0) {
      const joined = issue.path
        .map((seg) =>
          typeof seg === "string" || typeof seg === "number" ? String(seg) : "",
        )
        .filter(Boolean)
        .join(".");
      if (SAFE_FIELD_NAME_RE.test(joined)) {
        addHint(`invalid field "${joined}"`);
      }
    }
    const code = typeof issue.code === "string" ? issue.code.toLowerCase() : "";
    if (code === "too_big") {
      addHint("value exceeds maximum allowed size or count");
    } else if (code === "too_small") {
      addHint("value is below minimum required size or count");
    } else if (code === "invalid_enum_value" || code === "invalid_value") {
      addHint("unsupported enum option");
    } else if (code === "invalid_type") {
      addHint("type mismatch on one or more fields");
    }
  }

  return hints;
}

function extractSafeSchemaHints(rawMessage: string, cause: unknown): string[] {
  // 1. Prefer structured Zod issues directly from error.cause (never touches raw argument JSON)
  if (cause && typeof cause === "object") {
    const causeObj = cause as { issues?: unknown; errors?: unknown };
    if (Array.isArray(causeObj.issues)) {
      const fromIssues = extractSafeHintsFromIssues(causeObj.issues);
      if (fromIssues.length > 0) {
        return fromIssues;
      }
    }
    if (Array.isArray(causeObj.errors)) {
      const fromErrors = extractSafeHintsFromIssues(causeObj.errors);
      if (fromErrors.length > 0) {
        return fromErrors;
      }
    }
  }

  // 2. Only inspect the validation tail AFTER "Error message:" so model-supplied
  //    argument JSON inside "Value: {...}" is NEVER parsed or reflected.
  const errMsgMatch = /Error message:\s*([\s\S]+)$/i.exec(rawMessage);
  const validationSection = errMsgMatch?.[1]?.trim() ?? "";
  if (!validationSection) {
    return [];
  }

  // If the validation section is a serialized Zod issues JSON array, parse it structurally.
  if (validationSection.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(validationSection);
      if (Array.isArray(parsed)) {
        const fromJson = extractSafeHintsFromIssues(parsed);
        if (fromJson.length > 0) {
          return fromJson;
        }
      }
    } catch {
      // Fall through to allowlisted regex extraction on validationSection only.
    }
  }

  const hints: string[] = [];
  const seen = new Set<string>();
  const addHint = (hint: string) => {
    if (!seen.has(hint) && hints.length < 4) {
      seen.add(hint);
      hints.push(hint);
    }
  };

  const reqRe = /required(?:\s+field)?\s+["']([a-zA-Z0-9_.-]{1,48})["']/gi;
  let rm: RegExpExecArray | null = reqRe.exec(validationSection);
  while (rm !== null) {
    const field = rm[1]?.trim() ?? "";
    if (SAFE_FIELD_NAME_RE.test(field)) {
      addHint(`missing required field "${field}"`);
    }
    rm = reqRe.exec(validationSection);
  }

  const lower = validationSection.toLowerCase();
  if (
    lower.includes("too_big") ||
    lower.includes("too big") ||
    lower.includes("at most")
  ) {
    addHint("value exceeds maximum allowed size or count");
  }
  if (
    lower.includes("too_small") ||
    lower.includes("too small") ||
    lower.includes("at least")
  ) {
    addHint("value is below minimum required size or count");
  }
  if (lower.includes("invalid_enum") || lower.includes("invalid option")) {
    addHint("unsupported enum option");
  }
  if (
    lower.includes("expected string") ||
    lower.includes("expected number") ||
    lower.includes("expected array") ||
    lower.includes("expected object") ||
    lower.includes("invalid_type")
  ) {
    addHint("type mismatch on one or more fields");
  }

  return hints;
}

/**
 * Formats AI SDK tool-validation / unknown-tool stream errors into concise,
 * leak-proof UI stream diagnostics instead of collapsing them to a generic
 * message. Strictly gated on AI SDK error names so runtime errors thrown by
 * tool execute() implementations are never misclassified.
 */
const AI_TOOL_ERROR_STRING_PREFIXES = [
  "AI_InvalidToolInputError",
  "AI_NoSuchToolError",
  "AI_ToolCallRepairError",
] as const;

export function formatActionableToolStreamError(error: unknown): string | null {
  // AI SDK streams can deliver tool errors as plain strings (e.g.
  // "AI_InvalidToolInputError: Invalid input for tool ..."). Accept those when
  // they carry an AI SDK tool-error prefix so the same safe hints are shown.
  if (typeof error === "string") {
    const trimmed = error.trim();
    const prefix = AI_TOOL_ERROR_STRING_PREFIXES.find(
      (p) => trimmed.startsWith(`${p}:`) || trimmed.startsWith(p),
    );
    if (!prefix || trimmed.length > 4_000) return null;
    return formatActionableToolStreamError({
      name: prefix,
      message: trimmed,
    });
  }
  if (!error || typeof error !== "object") {
    return null;
  }
  const err = error as {
    name?: unknown;
    message?: unknown;
    toolName?: unknown;
    cause?: unknown;
  };
  const name = typeof err.name === "string" ? err.name : "";
  const message = typeof err.message === "string" ? err.message : "";

  // Check explicit AI SDK error names first (never misclassify AI_InvalidToolInputError
  // whose arguments happen to contain "no such tool", and never rewrite regular tool errors).
  if (name === "AI_InvalidToolInputError") {
    const rawTool =
      typeof err.toolName === "string" && err.toolName.trim()
        ? err.toolName.trim()
        : message.match(/Invalid input for tool\s+([a-zA-Z0-9_.:-]+)/i)?.[1];
    const safeTool =
      rawTool && SAFE_TOOL_NAME_RE.test(rawTool) ? rawTool : "tool";
    const hints = extractSafeSchemaHints(message, err.cause);
    return hints.length > 0
      ? `Invalid arguments for ${safeTool}: ${hints.join("; ")}.`
      : `Invalid arguments for ${safeTool}. Check required fields and parameter bounds.`;
  }

  if (name === "AI_NoSuchToolError") {
    const rawTool =
      typeof err.toolName === "string" && err.toolName.trim()
        ? err.toolName.trim()
        : message.match(
            /(?:unavailable tool|no such tool)[:\s]+["'`]?([a-zA-Z0-9_.:-]+)["'`]?/i,
          )?.[1];
    const safeTool =
      rawTool && SAFE_TOOL_NAME_RE.test(rawTool) ? rawTool : null;
    return safeTool
      ? `Unknown tool "${safeTool}". Call one of the declared tools directly instead of using a wrapper or undeclared name.`
      : "Unknown tool name. Call one of the declared tools directly.";
  }

  // Handle wrapped AI_ToolCallRepairError by inspecting its underlying cause
  // (or originalError when the repair error has no usable cause).
  if (name === "AI_ToolCallRepairError") {
    return (
      formatActionableToolStreamError(err.cause) ??
      formatActionableToolStreamError(
        (err as { originalError?: unknown }).originalError,
      )
    );
  }

  return null;
}
