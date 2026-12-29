import { initBotId } from "botid/client/core";
import { getClientBotMode } from "@/lib/bot-protection/client-mode";
import { botIdProtectedRoutes } from "@/lib/bot-protection/manifest";

export { botIdProtectedRoutes };

// Next runs this module before React hydration. Keep the Vercel path's
// exact existing route list and initialization untouched by default.
const mode = getClientBotMode();
if (mode === "vercel") {
  initBotId({ protect: botIdProtectedRoutes });
}
