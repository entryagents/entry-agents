import { initBotId } from "botid/client/core";
import { getClientBotMode } from "@/lib/bot-protection/client-mode";
import { botIdProtectedRoutes } from "@/lib/bot-protection/manifest";
import { installTurnstileFetch } from "@/lib/bot-protection/turnstile-client";

export { botIdProtectedRoutes };

// Next runs this module before React hydration. Keep the Vercel path's
// exact existing route list and initialization untouched by default.
const mode = getClientBotMode();
if (mode === "vercel") {
  initBotId({ protect: botIdProtectedRoutes });
} else if (typeof window !== "undefined") {
  installTurnstileFetch(
    window,
    document,
    mode,
    process.env.NEXT_PUBLIC_TURNSTILE_SITEKEY,
  );
}
