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
    for (const scenario of [
      "switch",
      "auth-error",
      "receipt-mismatch",
      "race",
      "monthly-retry",
    ]) {
      const page = await createPage(browser, origin, v);
      try {
        const query = new URLSearchParams({
          screen: "billing",
          state: "active",
          currency: "NGN",
          quote: scenario === "race" ? "balance-race" : "balance",
          theme: v.mobile ? "light" : "dark",
        });
        await page.navigate("/index.html?" + query);
        const snapshot = () =>
          page.evaluate(
            `(()=>{const main=document.querySelector("main")||document.body;return {text:main.innerText,requests:window.fixtureCalls.slice(),mutationLinks:[...main.querySelectorAll("button")].filter(b=>b.getClientRects().length&&!b.disabled).map(b=>b.textContent.trim())}})()`,
          );
        if (scenario === "race") {
          await page.wait(
            "window.fixtureCalls.some(c=>c.url==='/api/billing/me')",
          );
        } else {
          await page.wait('document.body.innerText.includes("$8.00")');
          if (scenario === "auth-error" || scenario === "monthly-retry") {
            await page.wait(
              `document.querySelector('[aria-label="Monthly posted usage"]')?.innerText.includes("$1.23")`,
            );
          }
        }
        const initial = await snapshot();
        let pending, recovered;
        if (scenario === "monthly-retry") {
          const monthlyText = () =>
            page.evaluate(
              `document.querySelector('[aria-label="Monthly posted usage"]').innerText`,
            );
          const counts = () =>
            page.evaluate(
              `(()=>({monthly:window.fixtureCalls.filter(c=>c.url==="/api/billing/monthly").length, billing:window.fixtureCalls.filter(c=>c.url==="/api/billing/me").length}))()`,
            );
          for (const mode of ["error", "wrong-period"]) {
            await page.evaluate(`window.fixtureSetMonthlyStatus("${mode}")`);
            await page.evaluate("window.fixtureRevalidateMonthly()");
            await page.wait(
              `document.querySelector('[aria-label="Monthly posted usage"]')?.innerText.includes("Monthly usage unavailable.")`,
            );
            assert.ok(!(await monthlyText()).includes("$1.23"));
            assert.ok(!(await monthlyText()).includes("$0.24"));
            pending = await snapshot();
            if (baseline) break;
            const before = await counts();
            await page.evaluate('window.fixtureSetMonthlyStatus("ready")');
            await page.evaluate(
              `document.querySelector('[aria-label="Retry monthly usage"]').click()`,
            );
            await page.wait(
              `document.querySelector('[aria-label="Monthly posted usage"]')?.innerText.includes("$1.23")`,
            );
            assert.ok((await monthlyText()).includes("$0.24"));
            const after = await counts();
            assert.equal(after.monthly, before.monthly + 1);
            assert.equal(after.billing, before.billing);
            recovered = await snapshot();
          }
          if (!baseline) {
            await page.evaluate('window.fixtureSetMonthlyStatus("error")');
            await page.evaluate("window.fixtureRevalidateMonthly()");
            await page.wait(
              `document.querySelector('[aria-label="Retry monthly usage"]') && !document.querySelector('[aria-label="Retry monthly usage"]').disabled`,
            );
            const before = await counts();
            await page.evaluate(
              `window.fixtureSetMonthlyStatus("delay");const retry=document.querySelector('[aria-label="Retry monthly usage"]');retry.click();retry.click();`,
            );
            await page.wait("window.fixtureMonthlyPending()===1");
            await page.wait(
              `document.querySelector('[aria-label="Retry monthly usage"]')?.disabled === true`,
            );
            assert.equal((await counts()).monthly, before.monthly + 1);
            assert.equal((await counts()).billing, before.billing);
            await page.evaluate("window.fixtureReleaseMonthly()");
            await page.wait(
              `document.querySelector('[aria-label="Monthly posted usage"]')?.innerText.includes("$1.23")`,
            );
            assert.ok((await monthlyText()).includes("$0.24"));
            recovered = await snapshot();
          }
        } else if (scenario === "race") {
          if (!baseline) {
            assert.ok(!initial.text.includes("$8.00"));
            await page.evaluate("window.fixtureSwitchQuoteAccount()");
            await page.wait(
              "window.fixtureCalls.filter(c=>c.url==='/api/billing/me').length>=2",
            );
            await page.evaluate("window.fixtureReleaseNextQuote()");
            pending = await snapshot();
            assert.ok(
              !pending.text.includes("$8.00"),
              "Old account in-flight receipt cannot expose previous credit",
            );
            await page.evaluate("window.fixtureReleaseQuote()");
            await page.wait('document.body.innerText.includes("$2.22")');
            recovered = await snapshot();
            assert.ok(!recovered.text.includes("$8.00"));
          } else pending = initial;
        } else if (scenario === "switch") {
          if (!baseline) {
            await page.evaluate(
              "[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Add credit').click()",
            );
            await page.wait("document.querySelector('#billing-topup-picker')");
            assert.equal(
              await page.evaluate(
                "document.querySelector('select[aria-label=\"Checkout currency\"]').value",
              ),
              "NGN",
            );
          }
          await page.evaluate("window.fixtureSwitchQuoteAccount()");
          await new Promise((resolve) => setTimeout(resolve, 200));
          pending = await snapshot();
          if (!baseline) {
            assert.ok(
              !pending.text.includes("$8.00"),
              "Old account balance still visible after new identity settled",
            );
            await page.wait(
              "window.fixtureCalls.filter(c=>c.url==='/api/billing/me').length>=2",
            );
            await page.evaluate("window.fixtureReleaseQuote()");
            await page.wait('document.body.innerText.includes("$2.22")');
            recovered = await snapshot();
            assert.ok(!recovered.text.includes("$8.00"));
            assert.equal(
              await page.evaluate(
                "Boolean(document.querySelector('#billing-topup-picker'))",
              ),
              false,
            );
            await page.evaluate(
              "[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Add credit').click()",
            );
            await page.wait("document.querySelector('#billing-topup-picker')");
            assert.equal(
              await page.evaluate(
                "document.querySelector('select[aria-label=\"Checkout currency\"]').value",
              ),
              "USD",
            );
          }
        } else if (scenario === "receipt-mismatch") {
          if (!baseline) {
            await page.evaluate("window.fixtureInjectWrongBillingReceipt()");
            pending = await snapshot();
            assert.ok(
              !pending.text.includes("$8.00"),
              "Receipt mismatch must hide the stale account balance",
            );
            assert.ok(
              !pending.text.includes("$2.22"),
              "Mismatched account receipt must not be displayed",
            );
            await page.evaluate("window.fixtureRecoverBillingReceipt()");
            await page.evaluate(
              "[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Retry billing').focus()",
            );
            await page.key("Enter");
            await page.wait('document.body.innerText.includes("$8.00")');
            recovered = await snapshot();
          } else pending = initial;
        } else {
          await page.evaluate("window.fixtureFailAuthRefresh()");
          pending = await snapshot();
          if (!baseline) {
            const monthlyBefore = pending.requests.filter(
              (call) => call.url === "/api/billing/monthly",
            ).length;
            await page.evaluate("window.fixtureRevalidateMonthly()");
            const after = await snapshot();
            assert.equal(
              after.requests.filter(
                (call) => call.url === "/api/billing/monthly",
              ).length,
              monthlyBefore,
              "No monthly fetch while account identity is unverified",
            );
            assert.ok(
              !pending.text.includes("$8.00"),
              "Old balance visible after auth receipt failure",
            );
            await page.evaluate("window.fixtureRecoverAuth()");
            await page.evaluate(
              "[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Retry billing').focus()",
            );
            await page.key("Enter");
            await page.wait('document.body.innerText.includes("$8.00")');
            recovered = await snapshot();
          }
        }
        if (!baseline && scenario !== "monthly-retry") {
          assert.ok(
            !pending.text.includes("Current plan"),
            "Unverified account may not expose plan or billing controls",
          );
          assert.ok(
            !pending.mutationLinks.includes("Add credit"),
            "Unverified account may not expose top-up action",
          );
        }
        assert.ok(
          [initial, pending, recovered]
            .filter(Boolean)
            .every((x) => x.requests.every((c) => c.method === "GET")),
        );
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        assert.equal(page.blockedOrigins.length, 0);
        report.push({ width: v.width, scenario, initial, pending, recovered });
        console.log(
          JSON.stringify({
            width: v.width,
            scenario,
            oldVisible: pending.text.includes("$8.00"),
            newVisible: recovered?.text.includes("$2.22"),
          }),
        );
        if (artifact)
          await writeFile(
            join(artifact, `billing-isolation-${v.width}-${scenario}.png`),
            await page.screenshot(),
          );
      } finally {
        await page.close();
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
