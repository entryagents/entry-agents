import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  extractWebPages,
  WEB_EXTRACT_CONCURRENCY,
  WEB_EXTRACT_MAX_BYTES,
} from "./web-extract-core";
import { MAX_WEB_REDIRECTS, readBoundedWebBody } from "./web-fetch-safety";

const example = "https://public.example/";
const publicDns = async () => [{ address: "8.8.8.8" }];

function redirect(location: string, onCancel: () => void = () => {}) {
  return new Response(new ReadableStream<Uint8Array>({ cancel: onCancel }), {
    status: 302,
    headers: { location },
  });
}

function text(body: string) {
  return new Response(body, { headers: { "content-type": "text/plain" } });
}

test("rejects private/mixed DNS answers before any fetch", async () => {
  for (const addresses of [
    ["127.0.0.1"],
    ["8.8.8.8", "10.0.0.1"],
    ["::ffff:192.168.1.1"],
    [],
  ]) {
    let sent = 0;
    const output = await extractWebPages([example], 400, undefined, {
      resolve: async () => addresses.map((address) => ({ address })),
      fetch: async () => {
        sent++;
        return text("unexpected");
      },
    });
    assert.equal(sent, 0);
    assert.equal(output.results[0]?.ok, false);
  }
});

test("validates every redirect hop and cancels the redirect body", async () => {
  for (const location of [
    "http://127.0.0.1/fixture",
    "https://private.example/",
  ]) {
    const requests: string[] = [];
    let cancelled = 0;
    const output = await extractWebPages([example], 400, undefined, {
      resolve: async (host) => [
        { address: host === "private.example" ? "10.0.0.1" : "8.8.8.8" },
      ],
      fetch: async (url, options) => {
        requests.push(url);
        assert.equal(options.redirect, "manual");
        return redirect(location, () => cancelled++);
      },
    });
    assert.deepEqual(requests, [example]);
    assert.equal(cancelled, 1);
    assert.equal(output.results[0]?.ok, false);
  }
});

test("public relative redirects preserve the requested URL and HTML excerpt", async () => {
  const requests: string[] = [];
  const output = await extractWebPages([example], 400, undefined, {
    resolve: publicDns,
    fetch: async (url, options) => {
      assert.equal(options.redirect, "manual");
      requests.push(url);
      if (requests.length === 1) return redirect("/doc");
      return new Response(
        "<title>Fixture</title><script>hidden</script><p>Useful</p>",
        {
          headers: { "content-type": "TEXT/HTML" },
        },
      );
    },
  });
  assert.deepEqual(requests, [example, "https://public.example/doc"]);
  assert.deepEqual(output, {
    count: 1,
    results: [
      {
        url: example,
        ok: true,
        title: "Fixture",
        excerpt: "Fixture Useful",
        truncated: false,
      },
    ],
  });
});

test("caps redirect hops and cancels every discarded response", async () => {
  let requests = 0;
  let cancelled = 0;
  const output = await extractWebPages([example], 400, undefined, {
    resolve: publicDns,
    fetch: async () => {
      requests++;
      return redirect("/loop", () => cancelled++);
    },
  });
  assert.equal(requests, MAX_WEB_REDIRECTS + 1);
  assert.equal(cancelled, requests);
  assert.equal(output.results[0]?.ok, false);
});

test("reads only a bounded prefix and cancels an oversized body", async () => {
  const bytes = new TextEncoder().encode("x".repeat(100_000));
  let pullCount = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pullCount++;
        controller.enqueue(bytes);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const output = await extractWebPages([example], 400, undefined, {
    resolve: publicDns,
    fetch: async () =>
      new Response(stream, { headers: { "content-type": "text/plain" } }),
  });
  assert.equal(pullCount, WEB_EXTRACT_MAX_BYTES / bytes.length + 1);
  assert.equal(cancelled, true);
  assert.deepEqual(output.results[0], {
    url: example,
    ok: true,
    title: example,
    excerpt: "x".repeat(400),
    truncated: true,
  });
});

test("cancel before or during DNS prevents transport invocation", async () => {
  for (const initiallyAborted of [true, false]) {
    const controller = new AbortController();
    let resolveCalled = false;
    let fetchCalls = 0;
    if (initiallyAborted) controller.abort();
    const output = await extractWebPages([example], 400, controller.signal, {
      resolve: () => {
        resolveCalled = true;
        controller.abort();
        return new Promise(() => {});
      },
      fetch: async () => {
        fetchCalls++;
        return text("unexpected");
      },
    });
    assert.equal(resolveCalled, !initiallyAborted);
    assert.equal(fetchCalls, 0);
    assert.equal(output.results[0]?.ok, false);
  }
});

test("cancellation releases a pending body reader", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        controller.abort();
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  await assert.rejects(
    readBoundedWebBody(new Response(stream), 100, controller.signal),
  );
  assert.equal(cancelled, true);
});

test("caps concurrency and preserves input order", async () => {
  const urls = Array.from(
    { length: 5 },
    (_, i) => `https://public.example/${i}`,
  );
  let active = 0;
  let peak = 0;
  const output = await extractWebPages(urls, 400, undefined, {
    resolve: publicDns,
    fetch: async (url) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return text(url);
    },
  });
  assert.equal(peak, WEB_EXTRACT_CONCURRENCY);
  assert.deepEqual(
    output.results.map((result) => result.url),
    urls,
  );
  assert.ok(output.results.every((result) => result.ok));
});

test("cancel non-success HTTP body and retain legacy error shape", async () => {
  let cancelled = false;
  const output = await extractWebPages([example], 400, undefined, {
    resolve: publicDns,
    fetch: async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 403 },
      ),
  });
  assert.equal(cancelled, true);
  assert.deepEqual(output.results[0], {
    url: example,
    ok: false,
    error: "HTTP 403",
  });
});

test("marks byte-capped HTML truncated even if cleaned text is short", async () => {
  // Each complete markup block is 20 bytes, so no partial script element.
  const html = "<script>xxx</script>".repeat(WEB_EXTRACT_MAX_BYTES / 20 + 1);
  const output = await extractWebPages([example], 400, undefined, {
    resolve: publicDns,
    fetch: async () =>
      new Response(html, { headers: { "content-type": "text/html" } }),
  });
  assert.deepEqual(output.results[0], {
    url: example,
    ok: true,
    title: "",
    excerpt: "",
    truncated: true,
  });
});

test("keeps UTF-8 character boundaries across chunks and does not mark an exact-length body truncated", async () => {
  const bytes = new TextEncoder().encode("aé");
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 2));
        controller.enqueue(bytes.subarray(2));
        controller.close();
      },
    }),
  );
  assert.deepEqual(await readBoundedWebBody(response, bytes.byteLength), {
    rawText: "aé",
    hitByteCap: false,
  });
});
