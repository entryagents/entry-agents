import "server-only";
import { createSnapGatewayTransport } from "./snap-gateway-transport";
import { buildSnapRequest, type ShadowState } from "./snap-decision";
import { getSnapPilotConfig } from "./snap-runtime-config";
import {
  mayPreflightSnapPilot,
  claimSnapRuntimeDispatch,
  settleSnapRuntimeDispatch,
  markSnapRuntimeUnknown,
  type SnapPilotTurn,
} from "./snap-runtime-store";

async function bounded<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => run(controller.signal))
        .catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Native Snap is observational only: never return a route selection or
 * customer debit. One authenticated GET before one durably authorized POST.
 * No raw prompt or provider errors leave the server. */
export async function runSnapRuntimeShadow(
  turn: SnapPilotTurn,
  state: ShadowState,
  fixture?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<void> {
  const config = getSnapPilotConfig();
  if (!config || config.ownerId !== turn.userId) return;
  if (!(await mayPreflightSnapPilot(turn))) return;
  const transport = createSnapGatewayTransport({
    apiKey: config.apiKey,
    ...(fixture?.fetchImpl ? { fetchImpl: fixture.fetchImpl } : {}),
  });
  const timeoutMs = fixture?.timeoutMs ?? 2_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_000)
    return;
  const preflight = await bounded(
    async (signal) => {
      await transport.preflight(signal);
      return true;
    },
    Math.min(750, timeoutMs),
  );
  const claim = await claimSnapRuntimeDispatch(
    turn,
    state,
    preflight === true,
    config,
  );
  if (!claim || claim.status !== "dispatching") return;
  // A claim is a one-shot permit returned only from the successful insertion.
  // Sending the stored request ensures exact immutable wire input. Never use
  // the evaluation key, rerun the classifier or regenerate a lost receipt.
  const request = JSON.parse(claim.requestBody) as ReturnType<
    typeof buildSnapRequest
  >;
  const raw = await bounded(
    (signal) => transport.send(request, claim.operationId, signal),
    timeoutMs,
  );
  if (raw !== null) {
    try {
      if (await settleSnapRuntimeDispatch(claim, raw)) return;
    } catch {
      /* preserve pending reserve */
    }
  }
  await markSnapRuntimeUnknown(claim).catch(() => {});
}
