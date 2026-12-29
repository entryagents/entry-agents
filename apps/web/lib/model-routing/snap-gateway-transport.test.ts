import { expect, test } from "bun:test";
import { buildSnapRequest, makeShadowState } from "./snap-decision";
import {
  createSnapGatewayTransport,
  SnapGatewayError,
} from "./snap-gateway-transport";

const request = buildSnapRequest(
  makeShadowState({ prompt: "synthetic", balanceCents: 100 }),
);
const operation = "fixture-snap-operation-001";
const signal = new AbortController().signal;
const catalog = {
  object: "list",
  data: [
    {
      id: "subq-snap-1.3",
      modelType: "decision",
      protocols: ["subq-decisions"],
      context_window: 393_216,
      cost: { input: 0.04, output: 0 },
      required_max_cost_usd: { text: 0.01572864 },
    },
  ],
};
const receiptId = "gwd_fixture_receipt_001";
const receipt = { model: "subq-snap-1.3", gateway: { request_id: receiptId } };

function json(value: unknown, status = 200, id?: string) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...(id ? { "x-gateway-request-id": id } : {}),
    },
  });
}

function transport(responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.push({ url: String(url), init });
    const response = responses.shift();
    if (!response) throw new Error("unexpected fetch");
    return response;
  }) as typeof fetch;
  return {
    client: createSnapGatewayTransport({ apiKey: "test-key", fetchImpl }),
    calls,
  };
}

test("preflights exact native catalog and dispatches one authenticated request", async () => {
  const { client, calls } = transport([
    json(catalog),
    json(receipt, 200, receiptId),
  ]);
  await client.preflight(signal);
  expect(await client.send(request, operation, signal)).toEqual(receipt);
  expect(calls.map((call) => call.url)).toEqual([
    "https://gateway.entry-agents.dev/v1/decision-models",
    "https://gateway.entry-agents.dev/v1/systemone",
  ]);
  expect(calls[0].init).toMatchObject({
    method: "GET",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  expect(calls[1].init).toMatchObject({
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  expect(new Headers(calls[1].init?.headers).get("Authorization")).toBe(
    "Bearer test-key",
  );
  expect(new Headers(calls[1].init?.headers).get("Idempotency-Key")).toBe(
    operation,
  );
  expect(JSON.parse(String(calls[1].init?.body))).toEqual(request);
});

test("404, empty, changed pricing or wrong catalog refuses dispatch preflight", async () => {
  for (const response of [
    json({}, 404),
    json({ object: "list", data: [] }),
    json({
      object: "list",
      data: [{ ...catalog.data[0], cost: { input: 0.08, output: 0 } }],
    }),
    json({ object: "list", data: [catalog.data[0], catalog.data[0]] }),
  ]) {
    const { client, calls } = transport([response]);
    await expect(client.preflight(signal)).rejects.toBeInstanceOf(
      SnapGatewayError,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.method).toBe("GET");
  }
});

test("failed or mismatched receipt does not retry or return response data", async () => {
  for (const response of [
    json({ error: "provider payload" }, 503),
    new Response("<html>Forbidden</html>", { status: 403 }),
    json(receipt, 200, "wrong"),
    json(receipt),
    json({ ...receipt, model: "other" }, 200, receiptId),
    new Response("x".repeat(65537), {
      headers: { "Content-Type": "application/json" },
    }),
  ]) {
    const { client, calls } = transport([json(catalog), response]);
    await client.preflight(signal);
    await expect(
      client.send(request, operation, signal),
    ).rejects.toBeInstanceOf(SnapGatewayError);
    expect(calls).toHaveLength(2);
  }
});

test("invalid operation id cannot trigger a network call", async () => {
  const { client, calls } = transport([]);
  await expect(client.send(request, "bad", signal)).rejects.toThrow(
    "invalid_snap_dispatch",
  );
  expect(calls).toHaveLength(0);
});

test("no paid request before a verified native catalog", async () => {
  const { client, calls } = transport([]);
  await expect(client.send(request, operation, signal)).rejects.toBeInstanceOf(
    SnapGatewayError,
  );
  expect(calls).toHaveLength(0);
});
