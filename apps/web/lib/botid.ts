import { checkBotId } from "botid/server";
import { isBotAction, type BotAction } from "@/lib/bot-protection/manifest";
import {
  readBotEnvironment,
  resolveBotMode,
  resolveIngressConfig,
  isAllowedIngressOrigin,
} from "@/lib/bot-protection/ingress-config";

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
    if (mode !== "selfhost-rate" || !isBotAction(action)) return denied;
    const config = resolveIngressConfig(env);
    if (!config) return { ...denied, ingressStatus: 503 as const };
    try {
      const { headers } = await import("next/headers");
      const requestHeaders = await headers();
      if (!isAllowedIngressOrigin(config, requestHeaders)) return denied;
      const { readIngressIdentity } =
        await import("@/lib/bot-protection/ingress-session");
      const identity = await readIngressIdentity(requestHeaders);
      if (!identity) return denied;
      const { admitIngress } =
        await import("@/lib/bot-protection/ingress-limit");
      const outcome = await admitIngress(config, identity, action);
      // Server-side admission is not a human-verification claim.
      return outcome === "allowed"
        ? { isHuman: false, isBot: false, isVerifiedBot: false }
        : {
            ...denied,
            ingressStatus:
              outcome === "limited" ? (429 as const) : (503 as const),
          };
    } catch {
      return { ...denied, ingressStatus: 503 as const };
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
