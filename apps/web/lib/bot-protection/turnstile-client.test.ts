import { describe, expect, test } from "bun:test";
import { getClientBotMode, resolveClientBotMode } from "./client-mode";
import {
  botIdProtectedRoutes,
  protectedAction,
  PROTECTED_ROUTES,
  TURNSTILE_CHALLENGE_PATH,
  TURNSTILE_TOKEN_HEADER,
} from "./manifest";
import {
  BotVerificationUnavailableError,
  createTurnstileFetch,
} from "./turnstile-client";

const origin = "https://entry.example.com";
const location = new URL(origin + "/chats/fixture") as unknown as Location;
const sitekey = "test-sitekey";
const challengeUrl = origin + TURNSTILE_CHALLENGE_PATH;
const asFetch = (
  fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
) => fn as unknown as typeof fetch;

function makeFixture() {
  const calls: Array<{ input: string | URL | Request; init?: RequestInit }> =
    [];
  const challenges: Array<{ action: string; cdata: string }> = [];
  let rawResponse: () => Promise<Response> = async () =>
    Response.json({ ok: true });
  let challengeResponse: ((action: string) => Response) | undefined;
  const raw = asFetch(async (input, init) => {
    calls.push({ input, init });
    if (input === TURNSTILE_CHALLENGE_PATH || input === challengeUrl) {
      const action = JSON.parse(String(init?.body)).action;
      const cdata = String(challenges.length + 1).padStart(76, "c");
      return (
        challengeResponse?.(action) ?? Response.json({ sitekey, action, cdata })
      );
    }
    return rawResponse();
  });
  const wrapped = createTurnstileFetch(
    raw,
    { mode: "turnstile", sitekey, location },
    async (challenge) => {
      challenges.push(challenge);
      return "fixture-token-" + challenges.length;
    },
  );
  return {
    calls,
    challenges,
    wrapped,
    raw,
    setRawResponse: (fn: () => Promise<Response>) => {
      rawResponse = fn;
    },
    setChallengeResponse: (fn: (action: string) => Response) => {
      challengeResponse = fn;
    },
  };
}

describe("default-off selfhost browser verification", () => {
  test("legacy manifest unchanged; all 12 exact route/action pairs map", () => {
    expect(botIdProtectedRoutes).toEqual([
      { path: "/api/chat", method: "POST" },
      { path: "/api/generate-pr", method: "POST" },
      { path: "/api/generate-title", method: "POST" },
      { path: "/api/sessions/*/generate-commit-message", method: "POST" },
      { path: "/api/sandbox", method: "POST" },
      { path: "/api/sessions", method: "POST" },
      { path: "/api/transcribe", method: "POST" },
      { path: "/api/transcribe/token", method: "POST" },
      { path: "/api/tts", method: "POST" },
    ]);
    expect(PROTECTED_ROUTES).toHaveLength(12);
    for (const route of PROTECTED_ROUTES) {
      expect(
        protectedAction(route.path.replace("*", "session-123"), route.method),
      ).toBe(route.action);
      expect(
        protectedAction(route.path.replace("*", "session-123"), "GET"),
      ).toBeNull();
    }
    for (const path of [
      "/api/chat/abc/stream",
      "/api/sandbox/status",
      "/api/sandbox/admission",
      TURNSTILE_CHALLENGE_PATH,
      "/api/sessions/a/b/generate-commit-message",
      "/api/sessions/a%2fb/generate-commit-message",
      "/api/chat-other",
    ])
      expect(protectedAction(path, "POST")).toBeNull();
  });

  test("production mode exact; mismatched mode fails closed for protected same-origin request only", async () => {
    expect(getClientBotMode()).toBe("vercel");
    expect(resolveClientBotMode(undefined, false, undefined)).toBe("vercel");
    expect(resolveClientBotMode("vercel", true, sitekey)).toBe("vercel");
    expect(resolveClientBotMode("turnstile", false, sitekey)).toBe("invalid");
    expect(resolveClientBotMode("turnstile", true, undefined)).toBe("invalid");
    expect(resolveClientBotMode("unexpected", true, sitekey)).toBe("invalid");
    expect(resolveClientBotMode("turnstile", true, sitekey)).toBe("turnstile");
    const { raw, calls } = makeFixture();
    const invalid = createTurnstileFetch(
      raw,
      { mode: "invalid", sitekey, location },
      async () => "unused",
    );
    await expect(
      invalid("/api/chat", { method: "POST" }),
    ).rejects.toBeInstanceOf(BotVerificationUnavailableError);
    expect(calls).toHaveLength(0);
    await invalid("/api/chat/id/stream");
    expect(calls).toHaveLength(1);
    const insecure = createTurnstileFetch(
      raw,
      {
        mode: "turnstile",
        sitekey,
        location: new URL("http://entry.example.com") as unknown as Location,
      },
      async () => "unused",
    );
    await expect(
      insecure("/api/chat", { method: "POST" }),
    ).rejects.toBeInstanceOf(BotVerificationUnavailableError);
    expect(calls).toHaveLength(1);
  });

  test("string, URL, Request, init overrides, body, headers and original signal preserved", async () => {
    const { wrapped, calls, challenges } = makeFixture();
    const controller = new AbortController();
    const input = new Request(origin + "/api/sandbox?sessionId=x", {
      method: "POST",
      body: "original",
      headers: { "x-original": "yes" },
      signal: controller.signal,
    });
    await wrapped(input, {
      method: "DELETE",
      headers: { "x-override": "yes" },
    });
    expect(challenges[0].action).toBe("sandbox_delete");
    expect(calls[1].input).toBe(input);
    expect(calls[1].init?.method).toBe("DELETE");
    expect(new Headers(calls[1].init?.headers).get("x-original")).toBeNull();
    expect(new Headers(calls[1].init?.headers).get("x-override")).toBe("yes");
    expect(input.bodyUsed).toBe(false);
    expect(await input.text()).toBe("original");
    const body = new FormData();
    body.set("file", new Blob(["audio"]), "voice.webm");
    const u = new URL(origin + "/api/transcribe");
    await wrapped(u, {
      method: "POST",
      body,
      signal: controller.signal,
      credentials: "include",
      cache: "no-cache",
    });
    expect(calls[3].input).toBe(u);
    expect(calls[3].init?.body).toBe(body);
    expect(calls[3].init?.signal).toBe(controller.signal);
    expect(calls[3].init?.credentials).toBe("include");
    expect(calls[3].init?.cache).toBe("no-cache");
    expect(calls[3].init?.redirect).toBe("error");
    expect(
      new Headers(calls[1].init?.headers).get(TURNSTILE_TOKEN_HEADER),
    ).toBe("fixture-token-1");
    expect(
      new Headers(calls[3].init?.headers).get(TURNSTILE_TOKEN_HEADER),
    ).toBe("fixture-token-2");
  });

  test("no challenge for external URLs, challenge path, or stream reconnect GET", async () => {
    const { wrapped, calls, challenges } = makeFixture();
    const init = { method: "POST", body: "raw" };
    await wrapped("https://other.example.com/api/chat", init);
    await wrapped("/api/chat/id/stream?startIndex=15");
    await wrapped(TURNSTILE_CHALLENGE_PATH, {
      method: "POST",
      body: JSON.stringify({ action: "chat" }),
    });
    expect(calls).toHaveLength(3);
    expect(calls[0].init).toBe(init);
    expect(challenges).toHaveLength(0);
    expect(
      calls.every(
        (call) => !new Headers(call.init?.headers).has(TURNSTILE_TOKEN_HEADER),
      ),
    ).toBe(true);
  });

  test("malformed, wrong sitekey/action, denied or oversized challenge never sends mutation", async () => {
    for (const response of [
      () =>
        Response.json({
          sitekey: "wrong",
          action: "chat",
          cdata: "a".repeat(76),
        }),
      () => Response.json({ sitekey, action: "tts", cdata: "a".repeat(76) }),
      () => Response.json({ sitekey, action: "chat", cdata: "bad" }),
      () => new Response("x".repeat(2048)),
      () => new Response(null, { status: 403 }),
    ]) {
      const f = makeFixture();
      f.setChallengeResponse(response);
      await expect(
        f.wrapped("/api/chat", { method: "POST" }),
      ).rejects.toBeInstanceOf(BotVerificationUnavailableError);
      expect(f.calls).toHaveLength(1);
      expect(f.challenges).toHaveLength(0);
    }
  });

  test("one fresh proof each for concurrent title/chat/voice; mutation rejection not replayed", async () => {
    const { wrapped, calls, challenges, setRawResponse } = makeFixture();
    await Promise.all([
      wrapped("/api/chat", { method: "POST" }),
      wrapped("/api/generate-title", { method: "POST" }),
      wrapped("/api/tts", { method: "POST" }),
    ]);
    const application = calls.filter(
      (c) => c.input !== challengeUrl && c.input !== TURNSTILE_CHALLENGE_PATH,
    );
    expect(application).toHaveLength(3);
    expect(
      new Set(
        application.map((c) =>
          new Headers(c.init?.headers).get(TURNSTILE_TOKEN_HEADER),
        ),
      ).size,
    ).toBe(3);
    expect(new Set(challenges.map((c) => c.action))).toEqual(
      new Set(["chat", "generate_title", "tts"]),
    );
    setRawResponse(async () => {
      throw new TypeError("ambiguous network failure");
    });
    await expect(wrapped("/api/chat", { method: "POST" })).rejects.toThrow(
      "ambiguous network failure",
    );
    expect(calls.filter((c) => c.input === "/api/chat")).toHaveLength(2);
    setRawResponse(async () => new Response(null, { status: 503 }));
    expect((await wrapped("/api/chat", { method: "POST" })).status).toBe(503);
    expect(calls.filter((c) => c.input === "/api/chat")).toHaveLength(3);
  });

  test("aborts before and during verification never submit mutation, including Request signal", async () => {
    const { raw, calls } = makeFixture();
    const before = new AbortController();
    before.abort();
    const wrapped = createTurnstileFetch(
      raw,
      { mode: "turnstile", sitekey, location },
      async (_challenge, signal) => {
        await new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return "fixture-token";
      },
    );
    await expect(
      wrapped("/api/chat", { method: "POST", signal: before.signal }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
    const during = new AbortController();
    const input = new Request(origin + "/api/chat", {
      method: "POST",
      signal: during.signal,
    });
    const work = wrapped(input);
    await new Promise((resolve) => setTimeout(resolve, 5));
    during.abort();
    await expect(work).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe(challengeUrl);
  });
});

test("destination changes during proof fail closed, while the challenge remains absolute same origin", async () => {
  const { raw, calls } = makeFixture();
  let base = origin + "/";
  const url = new URL(origin + "/api/chat");
  const wrapped = createTurnstileFetch(
    raw,
    { mode: "turnstile", sitekey, location, baseURI: () => base },
    async () => {
      url.hostname = "other.example.com";
      return "fixture-token";
    },
  );
  await expect(wrapped(url, { method: "POST" })).rejects.toBeInstanceOf(
    BotVerificationUnavailableError,
  );
  expect(calls).toHaveLength(1);
  expect(calls[0].input).toBe(challengeUrl);
  const relative = createTurnstileFetch(
    raw,
    { mode: "turnstile", sitekey, location, baseURI: () => base },
    async () => {
      base = "https://other.example.com/";
      return "fixture-token";
    },
  );
  await expect(
    relative("/api/chat", { method: "POST" }),
  ).rejects.toBeInstanceOf(BotVerificationUnavailableError);
  expect(calls).toHaveLength(2);
  expect(calls[1].input).toBe(challengeUrl);
});
