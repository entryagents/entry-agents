// Shared with the server verifier. This module contains no Node imports or
// secrets and may be bundled before React hydration.
export const BOT_ACTIONS = {
  chat: "chat",
  generatePr: "generate_pr",
  generateTitle: "generate_title",
  commitMessage: "commit_message",
  sandboxCreate: "sandbox_create",
  sandboxDelete: "sandbox_delete",
  sandboxExtend: "sandbox_extend",
  sessionCreate: "session_create",
  childChatCreate: "child_chat_create",
  transcribe: "transcribe",
  transcribeToken: "transcribe_token",
  tts: "tts",
} as const;
export type BotAction = (typeof BOT_ACTIONS)[keyof typeof BOT_ACTIONS];
export const TURNSTILE_TOKEN_HEADER = "x-entry-turnstile-token";
export const TURNSTILE_CHALLENGE_PATH = "/api/bot-verification/challenge";
const ACTIONS: ReadonlySet<string> = new Set(Object.values(BOT_ACTIONS));

export function isBotAction(value: unknown): value is BotAction {
  return typeof value === "string" && ACTIONS.has(value);
}

type ProtectedRoute = {
  path: string;
  method: "POST" | "DELETE";
  action: BotAction;
  legacyBotId: boolean;
};

export const PROTECTED_ROUTES = [
  { path: "/api/chat", method: "POST", action: "chat", legacyBotId: true },
  {
    path: "/api/generate-pr",
    method: "POST",
    action: "generate_pr",
    legacyBotId: true,
  },
  {
    path: "/api/generate-title",
    method: "POST",
    action: "generate_title",
    legacyBotId: true,
  },
  {
    path: "/api/sessions/*/generate-commit-message",
    method: "POST",
    action: "commit_message",
    legacyBotId: true,
  },
  {
    path: "/api/sandbox",
    method: "POST",
    action: "sandbox_create",
    legacyBotId: true,
  },
  {
    path: "/api/sessions",
    method: "POST",
    action: "session_create",
    legacyBotId: true,
  },
  {
    path: "/api/transcribe",
    method: "POST",
    action: "transcribe",
    legacyBotId: true,
  },
  {
    path: "/api/transcribe/token",
    method: "POST",
    action: "transcribe_token",
    legacyBotId: true,
  },
  { path: "/api/tts", method: "POST", action: "tts", legacyBotId: true },
  {
    path: "/api/sandbox",
    method: "DELETE",
    action: "sandbox_delete",
    legacyBotId: false,
  },
  {
    path: "/api/sandbox/extend",
    method: "POST",
    action: "sandbox_extend",
    legacyBotId: false,
  },
  {
    path: "/api/sessions/*/chats",
    method: "POST",
    action: "child_chat_create",
    legacyBotId: false,
  },
] as const satisfies readonly ProtectedRoute[];

export const botIdProtectedRoutes = PROTECTED_ROUTES.filter(
  (route) => route.legacyBotId,
).map(({ path, method }) => ({ path, method }));

export function protectedAction(
  pathname: string,
  method: string,
): BotAction | null {
  const route = PROTECTED_ROUTES.find(
    (entry) =>
      entry.method === method.toUpperCase() &&
      (entry.path === "/api/sessions/*/generate-commit-message"
        ? /^\/api\/sessions\/[A-Za-z0-9_-]+\/generate-commit-message$/.test(
            pathname,
          )
        : entry.path === "/api/sessions/*/chats"
          ? /^\/api\/sessions\/[A-Za-z0-9_-]+\/chats$/.test(pathname)
          : entry.path === pathname),
  );
  return route?.action ?? null;
}
