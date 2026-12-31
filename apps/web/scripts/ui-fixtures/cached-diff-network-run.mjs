import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createPage, launchChrome } from "./chromium.mjs";

const work = await mkdtemp(join(tmpdir(), "entry-cached-diff-network-"));
const baseline = process.argv.includes("--baseline");
let browser, server;
try {
  const built = spawnSync(
    process.env.BUN || "bun",
    [
      "build",
      "scripts/ui-fixtures/cached-diff-network-fixture.tsx",
      "--target=browser",
      "--production",
      "--minify",
      "--outfile",
      join(work, "bundle.js"),
    ],
    { stdio: "inherit" },
  );
  assert.equal(built.status, 0);
  const bundle = await readFile(join(work, "bundle.js"));
  let cachedCalls = 0,
    liveCalls = 0,
    mode = "absent";
  const diff = { files: [], summary: { additions: 0, deletions: 0 } };
  server = createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    res.setHeader("Cache-Control", "no-store");
    if (path === "/")
      return res
        .writeHead(200, { "Content-Type": "text/html" })
        .end(
          '<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/bundle.js"></script>',
        );
    if (path === "/bundle.js")
      return res
        .writeHead(200, { "Content-Type": "text/javascript" })
        .end(bundle);
    const json = (code, payload) =>
      res
        .writeHead(code, { "Content-Type": "application/json" })
        .end(JSON.stringify(payload));
    if (path === "/api/sessions/fixture/diff") {
      liveCalls++;
      return json(200, diff);
    }
    if (path !== "/api/sessions/fixture/diff/cached")
      return res.writeHead(404).end();
    cachedCalls++;
    if (mode === "absent")
      return json(404, { error: "No cached diff available" });
    if (mode === "transient" && cachedCalls === 1)
      return json(503, { error: "Temporarily unavailable" });
    return json(200, {
      data: diff,
      cachedAt: "2026-01-01T00:00:00.000Z",
      isStale: true,
    });
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome(join(work, "profile"));
  for (const mobile of [false, true]) {
    for (mode of ["absent", "transient", "present"]) {
      cachedCalls = 0;
      liveCalls = 0;
      const page = await createPage(browser, origin, {
        width: mobile ? 375 : 1440,
        height: mobile ? 812 : 900,
        mobile,
      });
      try {
        // Throttle both fixture assets and API requests before navigation.
        await page.send("Network.enable");
        await page.send("Network.emulateNetworkConditions", {
          offline: false,
          latency: 300,
          downloadThroughput: 64 * 1024,
          uploadThroughput: 32 * 1024,
          connectionType: "cellular3g",
        });
        cachedCalls = 0;
        liveCalls = 0;
        await page.navigate("/?throttled=1");
        const status = "document.querySelector('#status')?.textContent";
        if (mode === "absent") {
          await page.wait(`${status}==='No cached diff available'`, 15000);
          await new Promise((resolve) => setTimeout(resolve, 4500));
          const requests = cachedCalls;
          console.log(
            JSON.stringify({ mobile, mode, requests, windowMs: 4500 }),
          );
          assert.ok(baseline ? requests >= 2 : requests === 1);
          assert.equal(await page.evaluate(status), "No cached diff available");
          await page.evaluate("document.querySelector('button').click()");
          await page.wait(`${status}==='diff ready'`);
          assert.equal(liveCalls, 1);
        } else {
          await page.wait(`${status}==='diff ready'`, 15000);
          assert.equal(cachedCalls, mode === "transient" ? 2 : 1);
          console.log(JSON.stringify({ mobile, mode, requests: cachedCalls }));
        }
        assert.deepEqual(page.errors, []);
        assert.deepEqual(page.blockedOrigins, []);
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  await rm(work, { recursive: true, force: true });
}
