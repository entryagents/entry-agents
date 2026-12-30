import type { buildSnapRequest } from "./snap-decision";

const GATEWAY_ORIGIN = "https://gateway.entry-agents.dev";
const MAX_RESPONSE_BYTES = 64 * 1024;
const MODEL = "subq-snap-1.3";

export class SnapGatewayError extends Error {
  readonly kind: "unavailable" | "invalid_receipt";
  readonly status: number | null;

  constructor(kind: SnapGatewayError["kind"], status: number | null) {
    super(`Snap gateway ${kind}${status === null ? "" : ` (HTTP ${status})`}`);
    this.name = "SnapGatewayError";
    this.kind = kind;
    this.status = status;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new SnapGatewayError("unavailable", response.status);
  }
  if (
    !response.headers
      .get("content-type")
      ?.toLowerCase()
      .includes("application/json") ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {});
    throw new SnapGatewayError("invalid_receipt", response.status);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES)
        throw new SnapGatewayError("invalid_receipt", response.status);
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    await reader.cancel().catch(() => {});
    throw new SnapGatewayError("invalid_receipt", response.status);
  } finally {
    reader.releaseLock();
  }
}

/** Native gateway transport for an explicitly authorized synthetic evaluation
 * or a durably admitted runtime shadow. No alternate model, provider URL,
 * redirect or automatic retry. The caller owns budget and operation identity. */
export function createSnapGatewayTransport(params: {
  apiKey: string;
  fetchImpl?: typeof fetch;
}) {
  if (!params.apiKey || /[\r\n]/.test(params.apiKey))
    throw new Error("invalid_snap_gateway_key");
  const fetchImpl = params.fetchImpl ?? fetch;
  const auth = { Authorization: `Bearer ${params.apiKey}` };
  let catalogVerified = false;
  return {
    async preflight(signal: AbortSignal): Promise<void> {
      catalogVerified = false;
      const response = await fetchImpl(`${GATEWAY_ORIGIN}/v1/decision-models`, {
        method: "GET",
        headers: auth,
        cache: "no-store",
        redirect: "error",
        signal,
      });
      const list = record(await readJson(response));
      const entry =
        Array.isArray(list?.data) && list.data.length === 1
          ? list.data.find((value: unknown) => record(value)?.id === MODEL)
          : undefined;
      const route = record(entry);
      const cost = record(route?.cost);
      const reserve = record(route?.required_max_cost_usd);
      if (
        list?.object !== "list" ||
        route?.modelType !== "decision" ||
        !Array.isArray(route.protocols) ||
        !route.protocols.includes("subq-decisions") ||
        route.context_window !== 393_216 ||
        cost?.input !== 0.04 ||
        cost.output !== 0 ||
        reserve?.text !== 0.01572864
      )
        throw new SnapGatewayError("unavailable", response.status);
      catalogVerified = true;
    },
    async send(
      request: ReturnType<typeof buildSnapRequest>,
      operationId: string,
      signal: AbortSignal,
    ): Promise<unknown> {
      if (
        request.model !== MODEL ||
        request.store !== false ||
        request.max_cost_usd !== 0.016 ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(operationId)
      )
        throw new Error("invalid_snap_dispatch");
      if (!catalogVerified) throw new SnapGatewayError("unavailable", null);
      // Each call remains a one-attempt operation; the evaluator stops on unknown receipts.
      const response = await fetchImpl(`${GATEWAY_ORIGIN}/v1/systemone`, {
        method: "POST",
        headers: {
          ...auth,
          "Content-Type": "application/json",
          "Idempotency-Key": operationId,
        },
        body: JSON.stringify(request),
        cache: "no-store",
        redirect: "error",
        signal,
      });
      const body = record(await readJson(response));
      const receipt = record(body?.gateway);
      const requestId = response.headers.get("x-gateway-request-id");
      if (
        !requestId ||
        receipt?.request_id !== requestId ||
        body?.model !== MODEL
      )
        throw new SnapGatewayError("invalid_receipt", response.status);
      return body;
    },
  };
}
