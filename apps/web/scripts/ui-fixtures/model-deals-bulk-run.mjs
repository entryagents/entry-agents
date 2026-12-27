import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPage, launchChrome } from "./chromium.mjs";
const webRoot = resolve(import.meta.dirname, "../..");
const temp = await mkdtemp(join(tmpdir(), "entry-model-deals-bulk-"));
let server;
let browser;
const mime = {
  "index.html": "text/html",
  "global.css": "text/css",
  "model-deals-bulk-fixture.js": "text/javascript",
};
try {
  const build = spawnSync(
    process.env.BUN || "bun",
    [join(import.meta.dirname, "model-deals-bulk-build.mjs"), temp],
    { cwd: webRoot, stdio: "inherit" },
  );
  if (build.status !== 0) throw new Error("Model deals fixture build failed");
  server = createServer(async (req, res) => {
    const path =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (req.method !== "GET" || !Object.hasOwn(mime, path)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime[path],
      "Content-Security-Policy":
        "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
    });
    res.end(await readFile(join(temp, path)));
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  browser = await launchChrome(join(temp, "profile"));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const width of [320, 375, 1440]) {
    const page = await createPage(browser, origin, {
      width,
      height: 850,
      mobile: width < 600,
    });
    const evaluate = (expression) => page.evaluate(expression);
    const click = (selector) =>
      evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const clickButton = (label) =>
      evaluate(
        `[...document.querySelectorAll("button")].find(e=>e.textContent.trim()===${JSON.stringify(label)}).click()`,
      );
    const input = (selector, value) =>
      evaluate(
        `(()=>{const e=document.querySelector(${JSON.stringify(selector)});const proto=e.tagName==="SELECT"?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,"value").set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e.tagName==="SELECT"?"change":"input",{bubbles:true}));})()`,
      );
    try {
      const stale = width === 375;
      await page.navigate(
        `/index.html?theme=${width < 600 ? "light" : "dark"}&stale=${stale ? "1" : "0"}`,
      );
      await page.wait(
        `document.querySelector('[aria-label="Filter model deals"]')`,
      );
      assert.equal(
        await evaluate("document.documentElement.scrollWidth <= innerWidth"),
        true,
        "Initial viewport overflow",
      );
      assert.equal(
        await evaluate(
          '[...document.querySelectorAll("button")].some(e=>e.textContent.trim()==="Apply to draft")',
        ),
        false,
      );
      assert.equal(
        await evaluate(
          `document.querySelector('[aria-label="Select Disabled for bulk credit editing"]').disabled`,
        ),
        true,
      );
      await input('[aria-label="Filter model deals"]', "astra");
      await page.wait(
        'document.body.innerText.includes("Select visible enabled (1)")',
      );
      await evaluate(
        '[...document.querySelectorAll("label")].find(e=>e.innerText.includes("Select visible enabled")).querySelector("input").click()',
      );
      await page.wait('document.body.innerText.includes("1 selected")');
      await input('[aria-label="Filter model deals"]', "gemini");
      await page.wait(
        'document.body.innerText.includes("1 selected (1 hidden)")',
      );
      await click('[aria-label="Select Gemini for bulk credit editing"]');
      await page.wait(
        'document.body.innerText.includes("2 selected (1 hidden)")',
      );
      await input('[aria-label="Bulk credit target"]', "builder_monthly");
      await input('[aria-label="Bulk model credit value"]', "0.25");
      await page.wait(
        'document.body.innerText.includes("2 of 2 selected models · 2 rate rules change")',
      );
      assert.equal(
        await evaluate("document.documentElement.scrollWidth <= innerWidth"),
        true,
        "Bulk toolbar viewport overflow",
      );
      await clickButton("Apply to draft");
      await page.wait(
        'document.body.innerText.includes("2 models updated in the draft")',
      );
      assert.equal(
        await evaluate('window.fixtureCalls.some(c=>c.method==="PUT")'),
        false,
        "Draft unexpectedly persisted",
      );
      await input('[aria-label="Filter model deals"]', "");
      await page.wait(
        `document.querySelector('[aria-label="Astra credit value on Builder 28d"]')?.value==="0.25"`,
      );
      await clickButton("Save changes");
      await page.wait(
        stale
          ? 'document.body.innerText.includes("Refresh model credit settings before saving.")'
          : 'document.body.innerText.includes("Saved. New turns use these rates")',
      );
      const put = await evaluate(
        'window.fixtureCalls.find(c=>c.method==="PUT").body',
      );
      assert.equal(put.updatedAt, new Date(0).toISOString());
      for (const id of ["astra", "gemini"]) {
        const model = put.deals.find((d) => d.modelId === id);
        assert.equal(model.byPlan.builder_monthly.creditValueMultiplier, 0.25);
        assert.equal(model.byPlan.builder_monthly.enabled, false);
        assert.equal(model.byPlan.builder_monthly.stretchMultiplier, 2);
        assert.equal(model.byPlan.free.enabled, false);
      }
      for (const id of ["disabled", "other"])
        assert.equal(
          put.deals.find((d) => d.modelId === id).byPlan.builder_monthly
            .creditValueMultiplier,
          0.75,
        );
      assert.equal(
        await evaluate(
          `document.querySelector('[aria-label="Gemini credit value on Builder 28d"]')?.value`,
        ),
        "0.25",
        "Successful or stale draft retains edits",
      );
      assert.deepEqual(page.errors, []);
      assert.deepEqual(page.blockedOrigins, []);
      console.log(`PASS ${width}px ${stale ? "stale save" : "save"}`);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
