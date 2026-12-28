import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  BOT_ACTIONS,
  SITEVERIFY_URL,
  confirmCdata,
  issueCdata,
  isDedicatedReplayUrl,
  resolveBotMode,
  resolveTurnstileConfig,
  verifyTurnstile,
  type BotAction,
  type TurnstileVerificationInput,
} from "./turnstile.ts";

const now = 1_800_000_000_000;
const fixtureEnv = {
  ENTRY_WORKFLOW_BACKEND: "postgres",
  WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
  ENTRY_BOT_PROTECTION: "turnstile",
  NEXT_PUBLIC_ENTRY_BOT_PROTECTION: "turnstile",
  BETTER_AUTH_URL: "https://entry.example.com",
  NEXT_PUBLIC_TURNSTILE_SITEKEY: "fixture-widget",
  TURNSTILE_SECRET: "fixture-not-real-secret",
  TURNSTILE_CDATA_SECRET: "11".repeat(32),
  TURNSTILE_REPLAY_POSTGRES_URL:
    "postgresql://entry_turnstile_replay:fixture@127.0.0.1:54321/entry_turnstile_replay",
};
const config = resolveTurnstileConfig(fixtureEnv)!;
const scope = {
  userId: "u1",
  sessionId: "sess1",
  action: "chat" as BotAction,
  hostname: config.hostname,
};
const cdata = issueCdata(config.cdataKey, scope, now)!;
const input: TurnstileVerificationInput = {
  config,
  identity: scope,
  action: scope.action,
  origin: config.origin,
  token: "fixture-token",
};
const good = {
  success: true,
  hostname: config.hostname,
  action: "chat",
  cdata,
  challenge_ts: new Date(now).toISOString(),
};

test("default Vercel path is preserved, incomplete or mismatched selfhost setup cannot fall back", () => {
  assert.equal(resolveBotMode({}), "vercel");
  assert.equal(resolveBotMode({ WORKFLOW_TARGET_WORLD: "vercel" }), "vercel");
  assert.equal(resolveBotMode({ WORKFLOW_TARGET_WORLD: "local" }), "vercel");
  assert.equal(resolveBotMode(fixtureEnv), "turnstile");
  for (const env of [
    { ...fixtureEnv, ENTRY_WORKFLOW_BACKEND: undefined },
    { ...fixtureEnv, ENTRY_WORKFLOW_BACKEND: "unknown" },
    { ...fixtureEnv, WORKFLOW_TARGET_WORLD: undefined },
    { ...fixtureEnv, ENTRY_BOT_PROTECTION: undefined },
    { ...fixtureEnv, NEXT_PUBLIC_ENTRY_BOT_PROTECTION: "vercel" },
    { ENTRY_BOT_PROTECTION: "turnstile" },
    { NEXT_PUBLIC_ENTRY_BOT_PROTECTION: "turnstile" },
  ])
    assert.equal(resolveBotMode(env), "invalid");
});

test("exact public origin and dedicated, explicitly credentialed loopback replay store required", () => {
  assert.ok(config);
  for (const url of [
    "http://entry.example.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://entry.internal",
    "https://entry.example.com:8443",
    "https://a@entry.example.com",
    "https://entry.example.com/path",
    "https://entry.example.com?",
    "https://entry.example.com#",
    "https://entry.example.com/path/..",
    "https://entry..example.com",
  ])
    assert.equal(
      resolveTurnstileConfig({ ...fixtureEnv, BETTER_AUTH_URL: url }),
      null,
    );
  const goodUrl = fixtureEnv.TURNSTILE_REPLAY_POSTGRES_URL;
  assert.equal(isDedicatedReplayUrl(goodUrl), true);
  for (const url of [
    goodUrl.replace("127.0.0.1", "example.com"),
    goodUrl.replace("127.0.0.1", "localhost"),
    goodUrl.replace(":54321", ""),
    goodUrl.replace(":fixture", ""),
    goodUrl + "?host=evil.example",
    goodUrl + "#fragment",
    goodUrl.replace("/entry_turnstile_replay", "/customerdb"),
    goodUrl.replace("entry_turnstile_replay:", "postgres:"),
  ])
    assert.equal(isDedicatedReplayUrl(url), false);
  for (const key of [
    "TURNSTILE_SECRET",
    "TURNSTILE_CDATA_SECRET",
    "NEXT_PUBLIC_TURNSTILE_SITEKEY",
    "TURNSTILE_REPLAY_POSTGRES_URL",
  ] as const)
    assert.equal(
      resolveTurnstileConfig({ ...fixtureEnv, [key]: undefined }),
      null,
    );
});

test("cdata only matches the exact session, user, action, host and expiry", () => {
  assert.equal(cdata.length, 76);
  assert.equal(confirmCdata(config.cdataKey, cdata, scope, now), true);
  for (const s of [
    { ...scope, userId: "u2" },
    { ...scope, sessionId: "sess2" },
    { ...scope, action: "tts" as const },
    { ...scope, hostname: "other.example.com" },
  ])
    assert.equal(confirmCdata(config.cdataKey, cdata, s, now), false);
  for (const value of [
    null,
    "",
    cdata.slice(0, -1),
    cdata.slice(0, -1) + (cdata.endsWith("A") ? "B" : "A"),
    cdata + "=",
  ])
    assert.equal(confirmCdata(config.cdataKey, value, scope, now), false);
  assert.equal(
    confirmCdata(config.cdataKey, cdata, scope, now + 300001),
    false,
  );
  assert.equal(confirmCdata(config.cdataKey, cdata, scope, now - 30001), false);
  assert.notEqual(issueCdata(config.cdataKey, scope, now), cdata);
});

test("Siteverify endpoint is fixed, request strictly bound, concurrent replay wins once", async () => {
  const used = new Set<string>();
  let fetches = 0;
  const mockFetch = async (url: string, init: RequestInit) => {
    fetches++;
    assert.equal(url, SITEVERIFY_URL);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    assert.ok(init?.signal);
    assert.ok(init.body instanceof URLSearchParams);
    assert.equal(init.body.get("secret"), config.secret);
    assert.equal(init.body.get("response"), input.token);
    assert.equal(init.body.has("remoteip"), false);
    return Response.json(good);
  };
  const claim = async (digest: string) => {
    assert.match(digest, /^[a-f0-9]{64}$/);
    if (used.has(digest)) return false;
    used.add(digest);
    return true;
  };
  const results = await Promise.all(
    Array.from({ length: 32 }, () =>
      verifyTurnstile(input, { fetch: mockFetch, claim, now: () => now }),
    ),
  );
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(
    await verifyTurnstile(input, { fetch: mockFetch, claim, now: () => now }),
    false,
  );
  assert.equal(fetches, 33);
  assert.equal(used.size, 1);
});

test("wrong origin, malformed token, upstream failures and bad proofs never consume local replay claim", async () => {
  let calls = 0;
  let claims = 0;
  const claim = async () => {
    claims++;
    return true;
  };
  const unexpectedFetch = async () => {
    calls++;
    return Response.json(good);
  };
  for (const i of [
    { ...input, origin: "https://other.example.com" },
    { ...input, origin: null },
    { ...input, token: null },
    { ...input, token: "x".repeat(2049) },
    { ...input, token: "one, two" },
    { ...input, identity: { userId: "", sessionId: "sess1" } },
  ]) {
    assert.equal(
      await verifyTurnstile(i, {
        fetch: unexpectedFetch,
        claim,
        now: () => now,
      }),
      false,
    );
  }
  assert.equal(calls, 0);
  for (const response of [
    Response.json({ ...good, success: false }),
    Response.json({ ...good, success: "true" }),
    Response.json({ ...good, hostname: "other.example.com" }),
    Response.json({ ...good, action: "tts" }),
    Response.json({ ...good, cdata: "invalid" }),
    Response.json({
      ...good,
      cdata: issueCdata(config.cdataKey, { ...scope, sessionId: "other" }, now),
    }),
    Response.json({
      ...good,
      challenge_ts: new Date(now - 300001).toISOString(),
    }),
    Response.json({
      ...good,
      challenge_ts: new Date(now + 30001).toISOString(),
    }),
    new Response("{invalid"),
    new Response("x".repeat(16385)),
    new Response("", { status: 503 }),
  ]) {
    assert.equal(
      await verifyTurnstile(input, {
        fetch: async () => response,
        claim,
        now: () => now,
      }),
      false,
    );
  }
  assert.equal(
    await verifyTurnstile(input, {
      fetch: async () => {
        throw new Error("network");
      },
      claim,
      now: () => now,
    }),
    false,
  );
  assert.equal(claims, 0);
  assert.equal(
    await verifyTurnstile(input, {
      fetch: async () => Response.json(good),
      claim: async () => {
        throw new Error("database");
      },
      now: () => now,
    }),
    false,
  );
});

test("all twelve route/method pairs pass their server-defined action", () => {
  const routes = [
    ["chat", "POST", "chat"],
    ["generate-pr", "POST", "generate_pr"],
    ["generate-title", "POST", "generate_title"],
    ["sessions/[sessionId]/generate-commit-message", "POST", "commit_message"],
    ["sandbox", "POST", "sandbox_create"],
    ["sandbox", "DELETE", "sandbox_delete"],
    ["sandbox/extend", "POST", "sandbox_extend"],
    ["sessions", "POST", "session_create"],
    ["sessions/[sessionId]/chats", "POST", "child_chat_create"],
    ["transcribe", "POST", "transcribe"],
    ["transcribe/token", "POST", "transcribe_token"],
    ["tts", "POST", "tts"],
  ] as const;
  assert.deepEqual(
    new Set(routes.map((route) => route[2])),
    new Set(Object.values(BOT_ACTIONS)),
  );
  for (const [route, method, action] of routes) {
    const src = readFileSync(
      new URL(`../../app/api/${route}/route.ts`, import.meta.url),
      "utf8",
    );
    const start = src.indexOf("export async function " + method + "(");
    assert.ok(start >= 0);
    const end = src.indexOf("export async function", start + 1);
    assert.ok(
      src
        .slice(start, end < 0 ? undefined : end)
        .includes(
          action === "child_chat_create"
            ? `checkSelfhostBotProtection("${action}")`
            : `checkBotProtection("${action}")`,
        ),
    );
  }
});
