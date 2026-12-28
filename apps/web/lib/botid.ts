import { checkBotId } from "botid/server";
import {
  isBotAction,
  isTurnstileToken,
  readBotEnvironment,
  resolveBotMode,
  resolveTurnstileConfig,
  TURNSTILE_TOKEN_HEADER,
  verifyTurnstile,
  type BotAction,
} from "@/lib/bot-protection/turnstile";

/**
 * Shared Vercel BotID server-side configuration.
 *
 * `extraAllowedHosts` tells BotID which frontend origins are permitted to
 * call the protected endpoints — anything on our own domains plus Vercel
 * preview / sandbox URLs.
 */
export const botIdConfig = {
  advancedOptions: {
    extraAllowedHosts: [
      "vercel.com",
      "*.vercel.com",
      "*.vercel.dev",
      "*.vercel.run",
      "*.entry-agents.dev",
      "entryagents.app",
      "*.entryagents.app",
    ],
  },
};

export async function checkBotProtection(action?: BotAction) {
  const env = readBotEnvironment();
  const mode = resolveBotMode(env);
  if (mode !== "vercel") {
    const denied = { isHuman: false, isBot: true, isVerifiedBot: false };
    if (mode !== "turnstile" || !isBotAction(action)) return denied;
    const config = resolveTurnstileConfig(env);
    if (!config) return denied;
    try {
      const { headers } = await import("next/headers");
      const requestHeaders = await headers();
      const token = requestHeaders.get(TURNSTILE_TOKEN_HEADER);
      if (requestHeaders.get("origin") !== config.origin) return denied;
      if (token === null) return { ...denied, refreshRequired: true as const };
      if (!isTurnstileToken(token)) return denied;
      const { readTurnstileIdentity } =
        await import("@/lib/bot-protection/turnstile-session");
      const identity = await readTurnstileIdentity(requestHeaders);
      if (!identity) return denied;
      const { claimTurnstileDigest } =
        await import("@/lib/bot-protection/turnstile-replay");
      const allowed = await verifyTurnstile(
        {
          config,
          identity,
          action,
          origin: requestHeaders.get("origin"),
          token,
        },
        {
          fetch,
          claim: (digest) => claimTurnstileDigest(config.replayUrl, digest),
        },
      );
      return allowed
        ? { isHuman: true, isBot: false, isVerifiedBot: false }
        : denied;
    } catch {
      return denied;
    }
  }

  if (process.env.NODE_ENV !== "production") {
    return {
      isHuman: true,
      isBot: false,
      isVerifiedBot: false,
      bypassed: true,
    };
  }

  return checkBotId(botIdConfig);
}

/** Only the new self-host ingress contract gates child-chat creation.
 * Preserve the existing Vercel route behavior, including legacy desktop. */
export async function checkSelfhostBotProtection(action: BotAction) {
  if (resolveBotMode(readBotEnvironment()) === "vercel")
    return { isBot: false };
  return checkBotProtection(action);
}
