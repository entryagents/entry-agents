import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

import { isBotAction, type BotAction } from "./manifest";
export {
  BOT_ACTIONS,
  isBotAction,
  TURNSTILE_TOKEN_HEADER,
  type BotAction,
} from "./manifest";

export const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TTL_MS = 300_000;
const FUTURE_SKEW_MS = 30_000;

type Env = Readonly<Record<string, string | undefined>>;

/** Static property accesses preserve the Next public build-time mode/sitekey
 * rather than relying on a dynamic process.env read to match the client. */
export function readBotEnvironment(): Env {
  return {
    ENTRY_WORKFLOW_BACKEND: process.env.ENTRY_WORKFLOW_BACKEND,
    WORKFLOW_TARGET_WORLD: process.env.WORKFLOW_TARGET_WORLD,
    ENTRY_BOT_PROTECTION: process.env.ENTRY_BOT_PROTECTION,
    NEXT_PUBLIC_ENTRY_BOT_PROTECTION:
      process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION,
    NEXT_PUBLIC_TURNSTILE_SITEKEY: process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY,
    TURNSTILE_SECRET: process.env.TURNSTILE_SECRET,
    TURNSTILE_CDATA_SECRET: process.env.TURNSTILE_CDATA_SECRET,
    TURNSTILE_REPLAY_POSTGRES_URL: process.env.TURNSTILE_REPLAY_POSTGRES_URL,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
  };
}
export type BotMode = "vercel" | "turnstile" | "invalid";

/** Pseudonymous ingress-only rate keys; raw account/session IDs are never
 * stored in the dedicated replay database. Distinct domains avoid collision. */
export function issuanceScopeDigests(
  key: Buffer,
  identity: { userId: string; sessionId: string },
) {
  const digest = (scope: readonly string[]) =>
    createHmac("sha256", key)
      .update("entry-turnstile-issuance-v1:")
      .update(JSON.stringify(scope))
      .digest("hex");
  return {
    userDigest: digest(["user", identity.userId]),
    sessionDigest: digest(["session", identity.userId, identity.sessionId]),
  };
}

/** A self-host workflow declaration or either explicit Turnstile flag may
 * never fall through to the usual local-development BotID bypass. */
export function resolveBotMode(env: Env): BotMode {
  const selfHosted =
    env.ENTRY_WORKFLOW_BACKEND !== undefined ||
    env.WORKFLOW_TARGET_WORLD === "@workflow/world-postgres";
  const runtime = env.ENTRY_BOT_PROTECTION;
  const built = env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION;
  if (selfHosted || runtime === "turnstile" || built === "turnstile") {
    return env.ENTRY_WORKFLOW_BACKEND === "postgres" &&
      env.WORKFLOW_TARGET_WORLD === "@workflow/world-postgres" &&
      runtime === "turnstile" &&
      built === "turnstile"
      ? "turnstile"
      : "invalid";
  }
  return (!runtime || runtime === "vercel") && (!built || built === "vercel")
    ? "vercel"
    : "invalid";
}

export interface TurnstileConfig {
  origin: string;
  hostname: string;
  sitekey: string;
  secret: string;
  cdataKey: Buffer;
  replayUrl: string;
}

/** Dedicated local DB only. Never use POSTGRES_URL/customer Neon, default
 * ports, connection-string overrides, Unix sockets or remote hosts. */
export function isDedicatedReplayUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
      url.hostname === "127.0.0.1" &&
      Boolean(url.port) &&
      Number(url.port) > 0 &&
      Number(url.port) <= 65535 &&
      url.username === "entry_turnstile_replay" &&
      Boolean(url.password) &&
      url.pathname === "/entry_turnstile_replay" &&
      !url.search &&
      !url.hash &&
      !raw.includes("?") &&
      !raw.includes("#")
    );
  } catch {
    return false;
  }
}

export function resolveTurnstileConfig(env: Env): TurnstileConfig | null {
  const key = env.TURNSTILE_CDATA_SECRET;
  const secret = env.TURNSTILE_SECRET;
  const sitekey = env.NEXT_PUBLIC_TURNSTILE_SITEKEY;
  const replayUrl = env.TURNSTILE_REPLAY_POSTGRES_URL;
  if (
    resolveBotMode(env) !== "turnstile" ||
    !key ||
    !/^[a-fA-F0-9]{64}$/.test(key) ||
    !secret ||
    secret.length > 512 ||
    /\s/.test(secret) ||
    !sitekey ||
    sitekey.length > 128 ||
    /\s/.test(sitekey) ||
    !replayUrl ||
    !isDedicatedReplayUrl(replayUrl)
  )
    return null;
  try {
    const raw = env.BETTER_AUTH_URL;
    if (
      !raw ||
      !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*\/?$/.test(
        raw,
      )
    )
      return null;
    const url = new URL(raw);
    // Explicit public HTTPS origin only, never infer a host from request
    // headers or permit localhost/test hosts on self-host production.
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      (raw !== url.origin && raw !== url.origin + "/") ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(url.hostname) ||
      !url.hostname.includes(".") ||
      /^\d+(?:\.\d+){3}$/.test(url.hostname) ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/.test(
        url.hostname,
      )
    )
      return null;
    return {
      origin: url.origin,
      hostname: url.hostname,
      sitekey,
      secret,
      cdataKey: Buffer.from(key, "hex"),
      replayUrl,
    };
  } catch {
    return null;
  }
}

export interface TurnstileIdentity {
  userId: string;
  sessionId: string;
}
interface Scope extends TurnstileIdentity {
  action: BotAction;
  hostname: string;
}
function scopeIsValid(scope: Scope): boolean {
  return (
    isBotAction(scope.action) &&
    typeof scope.userId === "string" &&
    scope.userId.length > 0 &&
    scope.userId.length <= 256 &&
    typeof scope.sessionId === "string" &&
    scope.sessionId.length > 0 &&
    scope.sessionId.length <= 256
  );
}
function mac(key: Buffer, payload: Buffer, scope: Scope): Buffer {
  return createHmac("sha256", key)
    .update("entry-turnstile-v1\0")
    .update(payload)
    .update(
      JSON.stringify([
        scope.userId,
        scope.sessionId,
        scope.action,
        scope.hostname,
      ]),
    )
    .digest();
}
export function issueCdata(
  key: Buffer,
  scope: Scope,
  now = Date.now(),
): string | null {
  if (
    key.length !== 32 ||
    !scopeIsValid(scope) ||
    !Number.isSafeInteger(now) ||
    now < 0
  )
    return null;
  const payload = Buffer.alloc(25);
  payload[0] = 1;
  payload.writeBigUInt64BE(BigInt(now + TTL_MS), 1);
  randomBytes(16).copy(payload, 9);
  return Buffer.concat([payload, mac(key, payload, scope)]).toString(
    "base64url",
  );
}
export function confirmCdata(
  key: Buffer,
  cdata: unknown,
  scope: Scope,
  now = Date.now(),
): boolean {
  if (
    key.length !== 32 ||
    !scopeIsValid(scope) ||
    typeof cdata !== "string" ||
    cdata.length !== 76 ||
    !/^[A-Za-z0-9_-]+$/.test(cdata)
  )
    return false;
  const bytes = Buffer.from(cdata, "base64url");
  if (
    bytes.length !== 57 ||
    bytes[0] !== 1 ||
    bytes.toString("base64url") !== cdata
  )
    return false;
  const expiry = Number(bytes.readBigUInt64BE(1));
  if (
    !Number.isSafeInteger(expiry) ||
    expiry < now ||
    expiry > now + TTL_MS + FUTURE_SKEW_MS
  )
    return false;
  return timingSafeEqual(
    bytes.subarray(25),
    mac(key, bytes.subarray(0, 25), scope),
  );
}

export function isTurnstileToken(token: string | null): token is string {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= 2048 &&
    !/[,\s]/.test(token)
  );
}

export interface TurnstileVerificationInput {
  config: TurnstileConfig;
  identity: TurnstileIdentity;
  action: BotAction;
  origin: string | null;
  token: string | null;
}
interface VerificationDependencies {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  claim: (digest: string) => Promise<boolean>;
  now?: () => number;
}

/** No raw token or signed cdata is logged or stored by this verifier. The
 * successful atomic local claim is the final gate before handler execution. */
export async function verifyTurnstile(
  input: TurnstileVerificationInput,
  dependencies: VerificationDependencies,
): Promise<boolean> {
  const { config, identity, action, origin, token } = input;
  const scope = { ...identity, action, hostname: config.hostname };
  if (
    origin !== config.origin ||
    !scopeIsValid(scope) ||
    !isTurnstileToken(token)
  )
    return false;
  const now = dependencies.now ?? Date.now;
  try {
    const response = await dependencies.fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({ secret: config.secret, response: token }),
    });
    if (!response.ok) return false;
    const reader = response.body?.getReader();
    if (!reader) return false;
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        bytes += item.value.length;
        if (bytes > 16_384) {
          void reader.cancel().catch(() => undefined);
          return false;
        }
        chunks.push(item.value);
      }
    } finally {
      reader.releaseLock();
    }
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!result || typeof result !== "object") return false;
    const r = result as Record<string, unknown>;
    const currentTime = now();
    const timestamp =
      typeof r.challenge_ts === "string" ? Date.parse(r.challenge_ts) : NaN;
    if (
      r.success !== true ||
      r.hostname !== config.hostname ||
      r.action !== action ||
      !Number.isFinite(timestamp) ||
      timestamp < currentTime - TTL_MS ||
      timestamp > currentTime + FUTURE_SKEW_MS ||
      !confirmCdata(config.cdataKey, r.cdata, scope, currentTime)
    )
      return false;
    return (
      (await dependencies.claim(
        createHash("sha256").update(token).digest("hex"),
      )) === true
    );
  } catch {
    return false;
  }
}
