// Local billing quote timing contract. Synthetic data only.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const baseline = process.argv.includes("--baseline");
const input = process.argv.find((item) => item.startsWith("--input="));
const output = process.argv.find((item) => item.startsWith("--output="));
const artifact = output ? resolve(output.slice(9)) : null;
if (artifact) await mkdir(artifact, { recursive: true });
const tmp = await mkdtemp(join(tmpdir(), "entry-settings-fixture-"));
const work = input ? resolve(input.slice(8)) : tmp;
const webRoot = resolve(import.meta.dirname, "../..");
let browser, server;
const report = [];
const viewports = [
  { width: 320, height: 720, mobile: true },
  { width: 375, height: 812, mobile: true },
  { width: 1440, height: 900, mobile: false },
];
const mime = {
  "index.html": "text/html",
  "global.css": "text/css",
  "billing-accounts-fixture.js": "text/javascript",
};
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "billing-accounts-build.mjs"), work],
      { cwd: webRoot, stdio: "inherit" },
    );
    if (build.status !== 0) throw new Error("Settings fixture build failed");
  }
  server = createServer(async (req, res) => {
    const path =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!Object.hasOwn(mime, path) || req.method !== "GET") {
      res.writeHead(404).end();
      return;
    }
    try {
      res.writeHead(200, {
        "Content-Type": mime[path],
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
      });
      res.end(await readFile(join(work, path)));
    } catch {
      res.end();
    }
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome(join(tmp, "profile"));

  for (const v of viewports) {
    for (const currency of ["NGN", "USD"]) {
      for (const quote of [
        "delay",
        "error",
        "switch",
        "race",
        "auth-race",
        "auth-error",
      ]) {
        const page = await createPage(browser, origin, v);
        try {
          const query = new URLSearchParams({
            screen: "upgrade",
            state: "active",
            currency,
            quote,
            theme: v.mobile ? "light" : "dark",
          });
          await page.navigate("/index.html?" + query);
          await page.wait("document.querySelector('[role=dialog]')");
          const snapshot = () =>
            page.evaluate(
              `(()=>{const d=document.querySelector('[role=dialog]'); const a=d.querySelector('a[href^="/pricing?subscribe="]'); return {text:d.innerText,href:a?.getAttribute("href")??null,cta:a?.textContent.trim()??null,overflow:d.scrollWidth>d.clientWidth,requests:window.fixtureCalls.slice()}})()`,
            );
          const expected = currency === "NGN" ? "₦4,700" : "$3.50";
          const other = currency === "NGN" ? "$3.50" : "₦4,700";
          let initial, pending, recovered;
          if (quote === "delay") {
            await page.wait(
              "window.fixtureCalls.some(c=>c.url==='/api/billing/me')",
            );
            initial = await snapshot();
            if (!baseline) {
              assert.equal(initial.href, null);
              assert.ok(initial.text.includes("Checking price"), initial.text);
            }
            await page.evaluate("window.fixtureReleaseQuote()");
            await page.wait(
              `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(expected)})`,
            );
            recovered = await snapshot();
          } else if (quote === "error") {
            await new Promise((resolve) => setTimeout(resolve, 300));
            initial = await snapshot();
            if (!baseline) {
              assert.equal(initial.href, null);
              assert.ok(
                initial.text.includes("Price unavailable"),
                initial.text,
              );
              await page.evaluate("window.fixtureRecoverQuote()");
              await page.evaluate(
                "[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='Retry').focus()",
              );
              await page.key("Enter");
              await page.wait(
                `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(expected)})`,
              );
              recovered = await snapshot();
            }
          } else if (quote === "race") {
            await page.wait(
              "window.fixtureCalls.some(c=>c.url==='/api/billing/me')",
            );
            initial = await snapshot();
            if (!baseline) {
              assert.equal(initial.href, null);
              await page.evaluate("window.fixtureSwitchQuoteAccount()");
              await page.evaluate("window.fixtureReleaseNextQuote()");
              await page.wait(
                "window.fixtureCalls.filter(c=>c.url==='/api/billing/me').length>=2",
              );
              pending = await snapshot();
              assert.equal(
                pending.href,
                null,
                "Old account's delayed quote must be ignored",
              );
              await page.evaluate("window.fixtureReleaseQuote()");
              await page.wait(
                `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(other)})`,
              );
              recovered = await snapshot();
            }
          } else if (quote === "auth-race" || quote === "auth-error") {
            await page.wait(
              `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(expected)})`,
            );
            initial = await snapshot();
            if (!baseline && quote === "auth-race") {
              await page.evaluate("window.fixtureStartAuthSwitch()");
              await page.wait(
                "window.fixtureCalls.filter(c=>c.url==='/api/auth/info').length>=2",
              );
              pending = await snapshot();
              assert.equal(
                pending.href,
                null,
                "Cached previous identity cannot authorize a quote during auth switch",
              );
              await page.evaluate("window.fixtureReleaseAuth()");
              await page.wait(
                "window.fixtureCalls.filter(c=>c.url==='/api/billing/me').length>=2",
              );
              assert.equal((await snapshot()).href, null);
              await page.evaluate("window.fixtureReleaseQuote()");
              await page.wait(
                `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(other)})`,
              );
              recovered = await snapshot();
            } else if (!baseline) {
              await page.evaluate("window.fixtureFailAuthRefresh()");
              pending = await snapshot();
              assert.equal(
                pending.href,
                null,
                "Failed identity refresh cannot authorize cached quote",
              );
              assert.ok(pending.text.includes("Price unavailable"));
              await page.evaluate("window.fixtureRecoverAuth()");
              await page.evaluate(
                "[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='Retry').focus()",
              );
              await page.key("Enter");
              await page.wait(
                `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(expected)})`,
              );
              recovered = await snapshot();
            }
          } else {
            await page.wait(
              `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(expected)})`,
            );
            initial = await snapshot();
            await page.evaluate("window.fixtureSwitchQuoteAccount()");
            await new Promise((resolve) => setTimeout(resolve, 200));
            pending = await snapshot();
            if (!baseline) {
              assert.equal(pending.href, null);
              assert.ok(pending.text.includes("Checking price"), pending.text);
              await page.wait(
                "window.fixtureCalls.filter(c=>c.url==='/api/billing/me').length>=2",
              );
              await page.evaluate("window.fixtureReleaseQuote()");
              await page.wait(
                `document.querySelector('a[href="/pricing?subscribe=builder_weekly"]')?.textContent.includes(${JSON.stringify(other)})`,
              );
              recovered = await snapshot();
            }
          }
          const all = [initial, pending, recovered].filter(Boolean);
          assert.ok(
            all.every(
              (x) => !x.overflow && x.requests.every((c) => c.method === "GET"),
            ),
          );
          assert.equal(page.errors.length, 0, page.errors.join(" "));
          assert.equal(page.blockedOrigins.length, 0);
          report.push({
            width: v.width,
            currency,
            quote,
            initial,
            pending,
            recovered,
          });
          console.log(
            JSON.stringify({
              width: v.width,
              currency,
              quote,
              initial: initial.cta,
              pending: pending?.cta,
              recovered: recovered?.cta,
            }),
          );
          if (artifact)
            await writeFile(
              join(artifact, `quote-${v.width}-${currency}-${quote}.png`),
              await page.screenshot(),
            );
        } finally {
          await page.close();
        }
      }
    }
  }
  if (artifact)
    await writeFile(
      join(artifact, "report.json"),
      JSON.stringify(report, null, 2),
    );
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}
