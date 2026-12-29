export type ClientBotMode = "vercel" | "selfhost-rate" | "invalid";
export function resolveClientBotMode(
  mode: string | undefined,
  production: boolean,
): ClientBotMode {
  if (!mode || mode === "vercel") return "vercel";
  return mode === "selfhost-rate" && production ? "selfhost-rate" : "invalid";
}
export function getClientBotMode(): ClientBotMode {
  return resolveClientBotMode(
    process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION,
    process.env.NODE_ENV === "production",
  );
}
