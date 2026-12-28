import {
  isBotAction,
  issuanceScopeDigests,
  issueCdata,
  readBotEnvironment,
  resolveTurnstileConfig,
} from "@/lib/bot-protection/turnstile";
import { claimTurnstileIssuance } from "@/lib/bot-protection/turnstile-replay";
import { readTurnstileIdentity } from "@/lib/bot-protection/turnstile-session";

export const runtime = "nodejs";
const MAX_BODY = 1024;
const noStore = { "Cache-Control": "private, no-store" };
function forbidden() {
  return Response.json(
    { error: "Access denied" },
    { status: 403, headers: noStore },
  );
}

export async function POST(request: Request) {
  const config = resolveTurnstileConfig(readBotEnvironment());
  if (!config || request.headers.get("origin") !== config.origin)
    return forbidden();
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !request.body
  )
    return forbidden();
  const reader = request.body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, 3000);
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const result = await reader.read();
      if (timedOut) return forbidden();
      if (result.done) break;
      size += result.value.length;
      if (size > MAX_BODY) {
        void reader.cancel().catch(() => undefined);
        return forbidden();
      }
      chunks.push(result.value);
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (
      !data ||
      typeof data !== "object" ||
      !("action" in data) ||
      !isBotAction(data.action)
    )
      return forbidden();
    const identity = await readTurnstileIdentity(request.headers);
    if (!identity) return forbidden();
    if (
      !(await claimTurnstileIssuance(
        config.replayUrl,
        issuanceScopeDigests(config.cdataKey, identity),
      ))
    )
      return forbidden();
    const cdata = issueCdata(config.cdataKey, {
      ...identity,
      action: data.action,
      hostname: config.hostname,
    });
    if (!cdata) return forbidden();
    return Response.json(
      { sitekey: config.sitekey, action: data.action, cdata },
      { headers: noStore },
    );
  } catch {
    return forbidden();
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
