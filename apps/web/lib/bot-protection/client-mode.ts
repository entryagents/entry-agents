export type ClientBotMode = "vercel" | "turnstile" | "invalid";

export function resolveClientBotMode(
  mode: string | undefined,
  production: boolean,
  sitekey: string | undefined,
): ClientBotMode {
  if (!mode || mode === "vercel") return "vercel";
  if (
    mode === "turnstile" &&
    production &&
    sitekey &&
    sitekey.length <= 128 &&
    !/\s/.test(sitekey)
  ) {
    return "turnstile";
  }
  return "invalid";
}

// Next replaces these static public environment accesses at bundle time.
export function getClientBotMode(): ClientBotMode {
  return resolveClientBotMode(
    process.env.NEXT_PUBLIC_ENTRY_BOT_PROTECTION,
    process.env.NODE_ENV === "production",
    process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY,
  );
}
