import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createPage, launchChrome } from "./chromium.mjs";
const baseline = process.argv.includes("--baseline");
const input = process.argv.find((arg) => arg.startsWith("--input="));
const tmp = await mkdtemp(join(tmpdir(), "entry-settings-prefetch-"));
const work = input ? resolve(input.slice(8)) : tmp;
let browser, server;
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "settings-build.mjs"), work],
      { cwd: resolve(import.meta.dirname, "../.."), stdio: "inherit" },
    );
    assert.equal(build.status, 0);
  }
  const mime = {
    "index.html": "text/html",
    "global.css": "text/css",
    "settings-fixture.js": "text/javascript",
  };
  server = createServer(async (req, res) => {
    const path =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (req.method !== "GET" || !Object.hasOwn(mime, path))
      return res.writeHead(404).end();
    res
      .writeHead(200, {
        "Content-Type": mime[path],
        "Content-Security-Policy":
          "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
      })
      .end(await readFile(join(work, path)));
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  browser = await launchChrome(join(tmp, "profile"));
  const origin = "http://127.0.0.1:" + server.address().port;
  for (const viewport of [
    { width: 320, height: 720, mobile: true },
    { width: 1440, height: 900, mobile: false },
  ]) {
    for (const profile of [
      "twoG",
      "narrow",
      "latency",
      "saveData",
      "unknown",
      "offline",
      "fast",
    ]) {
      const page = await createPage(browser, origin, viewport);
      try {
        await page.navigate(
          "/?path=/settings/connections&state=ready&adminNav=1&prefetch=" +
            profile,
        );
        await page.wait(
          "document.querySelector('[aria-label=\"Admin navigation\"]')",
        );
        await new Promise((resolve) => setTimeout(resolve, 800));
        const prefetched = await page.evaluate("fixturePrefetches.slice()");
        if (profile === "fast" || baseline)
          assert.ok(prefetched.length > 0, "baseline/fast should prefetch");
        else
          assert.deepEqual(
            prefetched,
            [],
            "weak or offline must not warm any route",
          );
        if (viewport.mobile) {
          await page.evaluate(
            "document.querySelector('[aria-label=\"Open settings navigation\"]').click()",
          );
          await page.wait(
            "document.querySelector('[data-slot=\"sheet-content\"]')",
          );
        }
        const settingsLink = viewport.mobile
          ? '[data-slot="sheet-content"] a[href="/settings/profile"]'
          : 'aside a[href="/settings/profile"]';
        await page.evaluate(
          "document.querySelector(" +
            JSON.stringify(settingsLink) +
            ").focus()",
        );
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (!baseline && profile !== "fast") {
          assert.deepEqual(
            await page.evaluate("fixturePrefetches.slice()"),
            [],
            "intent cannot warm on weak link",
          );
          await page.evaluate('fixtureSetNetwork("fast")');
          await page.evaluate(
            "document.querySelector(" +
              JSON.stringify(settingsLink) +
              ").blur();document.querySelector(" +
              JSON.stringify(settingsLink) +
              ").focus()",
          );
          await page.wait('fixturePrefetches.includes("/settings/profile")');
          assert.equal(
            await page.evaluate(
              'fixturePrefetches.filter(x=>x==="/settings/profile").length',
            ),
            1,
          );
          if (!viewport.mobile) {
            await page.evaluate(
              `document.querySelector('[aria-label="Admin navigation"] a[href="/settings/admin/gateway"]').focus()`,
            );
            await page.wait(
              'fixturePrefetches.includes("/settings/admin/gateway")',
            );
            assert.equal(
              await page.evaluate(
                'fixturePrefetches.filter(x=>x==="/settings/admin/gateway").length',
              ),
              1,
            );
          }
        }
        await page.evaluate(
          "document.querySelector(" +
            JSON.stringify(settingsLink) +
            ").click()",
        );
        await page.wait('fixtureNavigation.includes("/settings/profile")');
        console.log(
          "PASS",
          viewport.width,
          profile,
          "initial speculative requests",
          prefetched.length,
        );
      } finally {
        await page.close();
      }
    }
  }
  if (!baseline) {
    const page = await createPage(browser, origin, {
      width: 1440,
      height: 900,
      mobile: false,
    });
    try {
      await page.navigate(
        "/?path=/settings/connections&state=ready&adminNav=1&prefetch=fast&holdIdle=1",
      );
      await page.wait(
        `document.querySelector('[aria-label="Admin navigation"]')&&fixtureIdleCount()>0`,
      );
      assert.deepEqual(await page.evaluate("fixturePrefetches.slice()"), []);
      await page.evaluate('fixtureSetNetwork("twoG");fixtureReleaseIdle()');
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.deepEqual(
        await page.evaluate("fixturePrefetches.slice()"),
        [],
        "idle callback must recheck network when dispatching",
      );
      console.log("PASS fast-to-2g before idle dispatch");
    } finally {
      await page.close();
    }
  }
} finally {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
}
