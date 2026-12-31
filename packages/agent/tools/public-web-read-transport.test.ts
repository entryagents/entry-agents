import { expect, mock, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { IncomingMessage, RequestOptions } from "node:http";

const observed: Array<{ url: URL; options: RequestOptions }> = [];
let encoding: string | undefined;
let status = 200;
let method = "GET";
let bodyLength = 0;
const request = mock(
  (
    url: URL,
    options: RequestOptions,
    callback: (message: IncomingMessage) => void,
  ) => {
    observed.push({ url, options });
    const handle = {
      once: () => undefined,
      end: () => {
        const message = new PassThrough() as unknown as IncomingMessage;
        message.statusCode = status;
        message.headers = {
          "content-type": "text/plain",
          ...(encoding ? { "content-encoding": encoding } : {}),
          ...(status === 302
            ? { location: "https://fixture.example/next" }
            : {}),
        };
        callback(message);
        if (method !== "HEAD") message.push("x".repeat(bodyLength));
        message.push(null);
      },
    };
    return handle;
  },
);
mock.module("node:https", () => ({ request }));
const { fetchPinnedPublicRead } = await import("./public-web-read");
const { readBoundedWebBody } = await import("./web-fetch-safety");

test("actual transport forwards direct pinned options and bounded body without automatic redirects", async () => {
  bodyLength = 30;
  const controller = new AbortController();
  const { response } = await fetchPinnedPublicRead(
    "https://93.184.216.34/public",
    { method: "GET", signal: controller.signal },
  );
  expect(observed[0]?.url.hostname).toBe("93.184.216.34");
  expect(observed[0]?.options).toMatchObject({
    agent: false,
    family: 4,
    rejectUnauthorized: true,
    signal: controller.signal,
  });
  expect(typeof observed[0]?.options.lookup).toBe("function");
  const read = await readBoundedWebBody(response, 10);
  expect(read).toEqual({ rawText: "x".repeat(10), hitByteCap: true });
  status = 302;
  bodyLength = 0;
  const redirect = await fetchPinnedPublicRead("https://93.184.216.34/public", {
    method: "GET",
    signal: controller.signal,
  });
  expect(redirect.response.status).toBe(302);
  expect(redirect.response.headers.get("location")).toBe(
    "https://fixture.example/next",
  );
  expect(request).toHaveBeenCalledTimes(2);
  await redirect.response.body?.cancel();
});

test("HEAD and unsupported encoding fail safely without opening new requests", async () => {
  const controller = new AbortController();
  status = 200;
  method = "HEAD";
  encoding = undefined;
  const head = await fetchPinnedPublicRead("https://93.184.216.34/public", {
    method: "HEAD",
    signal: controller.signal,
  });
  expect(head.response.body).toBeNull();
  method = "GET";
  encoding = "gzip";
  await expect(
    fetchPinnedPublicRead("https://93.184.216.34/public", {
      method: "GET",
      signal: controller.signal,
    }),
  ).rejects.toThrow("unsupported content encoding");
  controller.abort();
  const before = request.mock.calls.length;
  await expect(
    fetchPinnedPublicRead("https://93.184.216.34/public", {
      method: "GET",
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(request.mock.calls.length).toBe(before);
});
