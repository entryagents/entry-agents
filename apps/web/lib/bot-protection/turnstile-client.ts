import {
  protectedAction,
  TURNSTILE_CHALLENGE_PATH,
  TURNSTILE_TOKEN_HEADER,
  type BotAction,
} from "./manifest";
import type { ClientBotMode } from "./client-mode";

const SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const SCRIPT_TIMEOUT_MS = 15_000;
const API_POLL_INTERVAL_MS = 50;
let callbackSequence = 0;
const CHALLENGE_TIMEOUT_MS = 10_000;
const WIDGET_TIMEOUT_MS = 120_000;

type Fetch = typeof globalThis.fetch;
type FetchInput = Parameters<Fetch>[0];
type Challenge = { sitekey: string; action: BotAction; cdata: string };

export class BotVerificationUnavailableError extends Error {
  constructor() {
    super("Verification unavailable. Please try again.");
    this.name = "BotVerificationUnavailableError";
  }
}

function validToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= 2048 &&
    !/[\s,]/.test(token)
  );
}

function requestInformation(
  input: FetchInput,
  init: RequestInit | undefined,
  location: Location,
  baseURI: string,
) {
  const request = input instanceof Request ? input : undefined;
  try {
    const url = new URL(request?.url ?? String(input), baseURI);
    if (url.origin !== location.origin || url.username || url.password)
      return null;
    const action = protectedAction(
      url.pathname,
      init?.method ?? request?.method ?? "GET",
    );
    if (!action) return null;
    return {
      action,
      destination: url.href,
      secureOrigin: url.protocol === "https:",
      headers: new Headers(init?.headers ?? request?.headers),
      signal:
        init?.signal === null ? undefined : (init?.signal ?? request?.signal),
      mode: init?.mode ?? request?.mode,
    };
  } catch {
    return null;
  }
}

async function readChallenge(
  fetch: Fetch,
  challenge: BotAction,
  sitekey: string,
  origin: string,
  signal?: AbortSignal,
): Promise<Challenge> {
  const timeout = AbortSignal.timeout(CHALLENGE_TIMEOUT_MS);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(new URL(TURNSTILE_CHALLENGE_PATH, origin).href, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: challenge }),
    signal: deadline,
  });
  if (!res.ok || !res.body) throw new BotVerificationUnavailableError();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      deadline.throwIfAborted();
      if (result.done) break;
      size += result.value.length;
      if (size > 1024) throw new BotVerificationUnavailableError();
      chunks.push(result.value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (
    !data ||
    typeof data !== "object" ||
    !("sitekey" in data) ||
    !("action" in data) ||
    !("cdata" in data) ||
    data.sitekey !== sitekey ||
    data.action !== challenge ||
    typeof data.cdata !== "string" ||
    !/^[A-Za-z0-9_-]{76}$/.test(data.cdata)
  )
    throw new BotVerificationUnavailableError();
  return { sitekey, action: challenge, cdata: data.cdata };
}

export interface TurnstileAPI {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action: BotAction;
      cData: string;
      execution: "execute";
      appearance: "interaction-only";
      theme: "auto";
      size: "flexible" | "compact";
      retry: "never";
      "refresh-expired": "never";
      "refresh-timeout": "never";
      "response-field": false;
      callback(token: string): void;
      "error-callback"(): boolean;
      "expired-callback"(): void;
      "timeout-callback"(): void;
      "unsupported-callback"(): void;
    },
  ): string | undefined;
  execute(container: HTMLElement): void;
  remove(widget: string): void;
}

type TurnstileWindow = Window & { turnstile?: TurnstileAPI };

function isAPI(api: TurnstileAPI | undefined): api is TurnstileAPI {
  return Boolean(
    api &&
    typeof api.render === "function" &&
    typeof api.execute === "function" &&
    typeof api.remove === "function",
  );
}

export function createBrowserTokenProvider(
  win: TurnstileWindow,
  doc: Document,
) {
  let loading: Promise<TurnstileAPI> | null = null;
  let host: HTMLDivElement | null = null;

  function load(): Promise<TurnstileAPI> {
    if (loading) return loading;
    const script = doc.createElement("script");
    const callbacks = win as TurnstileWindow & Record<string, unknown>;
    let callbackName: string;
    do {
      callbackName = `__entryTurnstileLoaded_${++callbackSequence}`;
    } while (callbackName in callbacks);
    const promise = new Promise<TurnstileAPI>((resolve, reject) => {
      let settled = false;
      let providerReady = false;
      let poll: ReturnType<typeof setInterval> | undefined;
      const timer = setTimeout(() => finish(), SCRIPT_TIMEOUT_MS);
      function finish(api?: TurnstileAPI) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (poll !== undefined) clearInterval(poll);
        script.removeEventListener("load", check);
        script.removeEventListener("error", onError);
        if (callbacks[callbackName] === onProviderLoad)
          delete callbacks[callbackName];
        if (api) resolve(api);
        else {
          script.remove();
          reject(new BotVerificationUnavailableError());
        }
      }
      function check() {
        if (providerReady && isAPI(win.turnstile)) finish(win.turnstile);
      }
      function onProviderLoad() {
        providerReady = true;
        check();
      }
      function onError() {
        finish();
      }

      if (isAPI(win.turnstile)) {
        // An API already loaded elsewhere can be used directly. The official
        // ready() helper must not be called on asynchronous/deferred scripts.
        finish(win.turnstile);
      } else {
        // Register before append; native load is not Cloudflare API readiness.
        // CF documents explicit rendering with an onload callback for deferred
        // scripts. Poll only for the API methods after that provider callback,
        // never invoke ready() on a dynamically loaded script.
        callbacks[callbackName] = onProviderLoad;
        const url = new URL(SCRIPT_URL);
        url.searchParams.set("onload", callbackName);
        script.src = url.href;
        script.async = true;
        const nonce =
          doc.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
        if (nonce) script.nonce = nonce;
        script.addEventListener("load", check, { once: true });
        script.addEventListener("error", onError, { once: true });
        poll = setInterval(check, API_POLL_INTERVAL_MS);
        try {
          doc.head.append(script);
        } catch {
          finish();
        }
      }
    });
    loading = promise;
    void promise.catch(() => {
      if (loading === promise) loading = null;
    });
    return promise;
  }

  async function awaitLoad(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const promise = load();
    if (!signal) return promise;
    return new Promise<TurnstileAPI>((resolve, reject) => {
      const onAbort = () => {
        detach();
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      const detach = () => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      void promise.then(
        (api) => {
          detach();
          resolve(api);
        },
        (error) => {
          detach();
          reject(error);
        },
      );
    });
  }

  function mountWidget() {
    if (!doc.body) throw new BotVerificationUnavailableError();
    if (!host || !host.isConnected) {
      host = doc.createElement("div");
      host.dataset.entryVerification = "";
      Object.assign(host.style, {
        position: "fixed",
        bottom: "16px",
        right: "16px",
        width: "min(300px, calc(100vw - 32px))",
        maxHeight: "calc(100dvh - 32px)",
        overflowY: "auto",
        zIndex: "2147483647",
        display: "grid",
        gap: "8px",
        pointerEvents: "none",
      });
      doc.body.append(host);
    }
    const container = doc.createElement("div");
    container.setAttribute("aria-label", "Security verification");
    container.setAttribute("role", "group");
    container.style.pointerEvents = "auto";
    host.append(container);
    return container;
  }

  async function verify(
    challenge: Challenge,
    signal?: AbortSignal,
  ): Promise<string> {
    const api = await awaitLoad(signal);
    signal?.throwIfAborted();
    const container = mountWidget();
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let widget: string | undefined;
      const onAbort = () => finish();
      const timer = setTimeout(() => finish(), WIDGET_TIMEOUT_MS);
      function cleanup() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (widget !== undefined) {
          try {
            api.remove(widget);
          } catch {
            /* remove container regardless */
          }
          widget = undefined;
        }
        container.remove();
        if (host && !host.childElementCount) {
          host.remove();
          host = null;
        }
      }
      function finish(token?: string) {
        if (settled) return;
        settled = true;
        cleanup();
        if (validToken(token) && !signal?.aborted) resolve(token);
        else reject(new BotVerificationUnavailableError());
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return finish();
      try {
        widget = api.render(container, {
          sitekey: challenge.sitekey,
          action: challenge.action,
          cData: challenge.cdata,
          execution: "execute",
          appearance: "interaction-only",
          theme: "auto",
          // The provider's flexible widget needs 300px of available width.
          size:
            container.getBoundingClientRect().width < 300
              ? "compact"
              : "flexible",
          retry: "never",
          "refresh-expired": "never",
          "refresh-timeout": "never",
          "response-field": false,
          callback: finish,
          "error-callback": () => {
            finish();
            return true;
          },
          "expired-callback": () => finish(),
          "timeout-callback": () => finish(),
          "unsupported-callback": () => finish(),
        });
        // render may synchronously call a callback; clean its returned id too.
        if (settled) cleanup();
        else if (!widget) finish();
        else api.execute(container);
      } catch {
        finish();
      }
    });
  }

  return verify;
}

export function createTurnstileFetch(
  rawFetch: Fetch,
  config: {
    mode: ClientBotMode;
    sitekey?: string;
    location: Location;
    baseURI?: () => string;
  },
  verify: (challenge: Challenge, signal?: AbortSignal) => Promise<string>,
): Fetch {
  const wrapped: Fetch = Object.assign(
    async (input: FetchInput, init?: RequestInit) => {
      if (config.mode === "vercel") return rawFetch(input, init);
      // Snapshot options before the asynchronous proof; retain application
      // body and signal references, not a clone or a reserialization.
      const originalInit = init ? { ...init } : undefined;
      const request = requestInformation(
        input,
        originalInit,
        config.location,
        config.baseURI?.() ?? config.location.href,
      );
      if (!request) return rawFetch(input, init);
      if (
        config.mode !== "turnstile" ||
        !config.sitekey ||
        !request.secureOrigin ||
        request.mode === "no-cors"
      )
        throw new BotVerificationUnavailableError();
      request.signal?.throwIfAborted();
      let token: string;
      try {
        const challenge = await readChallenge(
          rawFetch,
          request.action,
          config.sitekey,
          config.location.origin,
          request.signal,
        );
        request.signal?.throwIfAborted();
        token = await verify(challenge, request.signal);
        if (!validToken(token)) throw new BotVerificationUnavailableError();
        request.signal?.throwIfAborted();
      } catch {
        request.signal?.throwIfAborted();
        throw new BotVerificationUnavailableError();
      }
      // The browser resolves a relative URL against document.baseURI; a
      // mutable URL object or <base> can change while verification is pending.
      // Recheck the exact resolved destination synchronously before forwarding
      // the proof so it can never leave the original same-origin route.
      const current = requestInformation(
        input,
        originalInit,
        config.location,
        config.baseURI?.() ?? config.location.href,
      );
      if (
        !current ||
        current.destination !== request.destination ||
        current.action !== request.action ||
        !current.secureOrigin
      ) {
        throw new BotVerificationUnavailableError();
      }
      request.signal?.throwIfAborted();
      request.headers.set(TURNSTILE_TOKEN_HEADER, token);
      // Preserve original fetch input/body/method/credentials/cache/signal; do
      // not read or clone the application body. Refuse redirects, especially
      // cross-origin redirects which could forward the proof header.
      // There is exactly one application dispatch. No retry on HTTP or transport
      // failure, and no token reuse across independent requests.
      return rawFetch(input, {
        ...originalInit,
        headers: request.headers,
        redirect: "error",
      });
    },
    { preconnect: rawFetch.preconnect },
  );
  return wrapped;
}

const INSTALLED = Symbol.for("entry.turnstile.fetch");
export function installTurnstileFetch(
  win: TurnstileWindow,
  doc: Document,
  mode: ClientBotMode,
  sitekey?: string,
): void {
  if (
    mode === "vercel" ||
    (win.fetch as Fetch & { [INSTALLED]?: boolean })[INSTALLED]
  )
    return;
  const wrapped = createTurnstileFetch(
    win.fetch.bind(win) as Fetch,
    { mode, sitekey, location: win.location, baseURI: () => doc.baseURI },
    createBrowserTokenProvider(win, doc),
  );
  Object.defineProperty(wrapped, INSTALLED, { value: true });
  win.fetch = wrapped;
}
