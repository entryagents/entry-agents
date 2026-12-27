import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const tmp = await mkdtemp(join(tmpdir(), "entry-image-model-ui-"));
const root = resolve(import.meta.dirname, "../..");
let server;
let browser;
let scenarios = 0;
const mime = {
  "index.html": "text/html",
  "global.css": "text/css",
  "image-model-policy-fixture.js": "text/javascript",
};
try {
  const build = spawnSync(
    process.env.BUN || "bun",
    [join(import.meta.dirname, "image-model-policy-build.mjs"), tmp],
    { cwd: root, stdio: "inherit" },
  );
  if (build.status !== 0) throw new Error("Fixture bundle failed");
  server = createServer(async (req, res) => {
    const file =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!Object.hasOwn(mime, file) || req.method !== "GET") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime[file],
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
    });
    res.end(await readFile(join(tmp, file)));
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome(join(tmp, "profile"));
  for (const viewport of [
    { width: 320, height: 720, mobile: true },
    { width: 375, height: 812, mobile: true },
    { width: 390, height: 844, mobile: true },
    { width: 1440, height: 900, mobile: false },
  ]) {
    for (const [screen, state] of [
      ["admin", "ready"],
      ["admin", "outage"],
      ["admin", "stale"],
      ["user", "ready"],
      ["user", "active"],
      ["user", "denied"],
      ["user", "outage"],
      ["user", "stale"],
      ["user", "paused-stale"],
      ["user", "saved"],
      ["user", "request-error"],
    ]) {
      if (process.argv.includes("--user-only") && screen !== "user") continue;
      if (process.argv.includes("--admin-only") && screen !== "admin") continue;
      if (screen === "admin" && viewport.width === 375) continue;
      if (screen === "user" && viewport.width === 390) continue;
      for (const theme of screen === "user"
        ? ["light", "dark"]
        : [viewport.mobile ? "light" : "dark"]) {
        const page = await createPage(browser, origin, viewport);
        try {
          await page.navigate(
            `/?screen=${screen}&state=${state}&theme=${theme}`,
          );
          await page.wait(
            screen === "admin"
              ? 'document.querySelector("main").innerText.includes("Enabled models")'
              : "window.fixtureImageReads>0",
          );
          if (screen === "user")
            await new Promise((resolve) => setTimeout(resolve, 200));
          const text = await page.evaluate(
            'document.querySelector("main").innerText',
          );
          const bounds = await page.evaluate(
            "({width:innerWidth,scroll:document.documentElement.scrollWidth})",
          );
          assert.ok(
            bounds.scroll <= bounds.width + 1,
            `horizontal overflow ${screen}/${state}/${viewport.width}`,
          );
          const click = async (aria) => {
            await page.evaluate(
              `document.querySelector('[aria-label='+JSON.stringify(${JSON.stringify(aria)})+']').click()`,
            );
          };
          const textClick = async (name) => {
            await page.evaluate(
              `[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()===${JSON.stringify(name)}).click()`,
            );
          };
          if (screen === "admin" && state === "ready") {
            const names =
              await page.evaluate(`[...document.querySelectorAll("main span")]
            .filter(e=>["GPT Image 2.6 Flare","GPT Image 2.6 Sunburst"].includes(e.textContent.trim()))
            .filter(e=>e.getBoundingClientRect().width>0)
            .map(e=>({name:e.textContent.trim(), clipped:e.scrollWidth>e.clientWidth+1 && getComputedStyle(e).overflowX==="hidden", ellipsis:getComputedStyle(e).textOverflow==="ellipsis"}))`);
            for (const name of [
              "GPT Image 2.6 Flare",
              "GPT Image 2.6 Sunburst",
            ]) {
              assert.ok(
                names.some((n) => n.name === name && !n.clipped && !n.ellipsis),
                `full model name ${name} at ${screen}/${viewport.width}`,
              );
            }
          }
          if (
            ((screen === "admin" && state === "ready") ||
              (screen === "user" && state === "active")) &&
            process.env.IMAGE_POLICY_SCREENSHOTS_DIR
          ) {
            await mkdir(process.env.IMAGE_POLICY_SCREENSHOTS_DIR, {
              recursive: true,
            });
            if (screen === "admin") await textClick("Builder");
            await writeFile(
              join(
                process.env.IMAGE_POLICY_SCREENSHOTS_DIR,
                `${screen}-${viewport.width}.png`,
              ),
              await page.screenshot(),
            );
            await page.evaluate(
              'document.documentElement.classList.toggle("dark")',
            );
            await writeFile(
              join(
                process.env.IMAGE_POLICY_SCREENSHOTS_DIR,
                `${screen}-${viewport.width}-${viewport.mobile ? "dark" : "light"}.png`,
              ),
              await page.screenshot(),
            );
            await page.evaluate(
              'document.documentElement.classList.toggle("dark")',
            );
          }
          if (screen === "admin") {
            assert.ok(text.includes("Paused for billing safety"));
            if (state === "ready") {
              assert.ok(text.includes("$0.01992–$0.107"));
              await textClick("Builder");
              assert.ok(
                await page.evaluate(
                  'document.querySelector("[aria-label=\\"Enable Builder image access\\"]").getAttribute("aria-checked")==="true"',
                ),
              );
              await click("Enable Builder image access");
              await textClick("Save");
              await page.wait(
                'window.fixtureImageCalls.some(c=>c.method==="POLICY")',
              );
              assert.equal(
                await page.evaluate(
                  'window.fixtureImageCalls.find(c=>c.method==="POLICY").policy.tiers.builder.enabled',
                ),
                false,
              );
            } else if (state === "outage") {
              assert.ok(text.includes("Catalog unavailable."));
              await click("Enable gateway image access");
              await textClick("Save");
              await page.wait(
                'window.fixtureImageCalls.some(c=>c.method==="POLICY")',
              );
              assert.equal(
                await page.evaluate(
                  'window.fixtureImageCalls.find(c=>c.method==="POLICY").policy.enabled',
                ),
                false,
              );
            } else {
              assert.ok(
                text.includes("removed-model") && text.includes("Unavailable"),
              );
              await click("Enable removed-model globally");
              await textClick("Save");
              await page.wait(
                'window.fixtureImageCalls.some(c=>c.method==="POLICY")',
              );
              assert.equal(
                await page.evaluate(
                  'window.fixtureImageCalls.find(c=>c.method==="POLICY").policy.defaultModelId',
                ),
                null,
              );
            }
          } else {
            const selector = "#preferred-image-model";
            const visible = ["active", "stale", "saved"].includes(state);
            assert.equal(
              await page.evaluate(
                `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
              ),
              visible,
              "Only eligible and runtime-enabled settings expose a preference",
            );
            assert.equal(
              await page.evaluate("window.fixtureImageCalls.length"),
              0,
              "No preference is mutated on mount",
            );
            if (!visible) {
              assert.equal(
                text.trim(),
                "",
                "Paused, denied or unavailable settings add no copy or control",
              );
              if (state === "paused-stale")
                assert.equal(
                  await page.evaluate(
                    "window.fixtureImageUser.preferredModelId",
                  ),
                  "removed-model",
                );
            } else {
              const details = await page.evaluate(
                `(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect();return {value:e.value,height:r.height,width:r.width,left:r.left,right:r.right,labels:[...e.options].map(o=>({value:o.value,text:o.text,disabled:o.disabled})),hint:document.querySelector("#preferred-image-model-hint").innerText}})()`,
              );
              assert.ok(
                details.left >= 0 &&
                  details.right <= viewport.width &&
                  details.height >= 32 &&
                  details.height <= 44,
                "Compact image-only setting fits",
              );
              assert.ok(
                details.labels.some(
                  (o) =>
                    o.text.includes("GPT Image 2.6 Sunburst") &&
                    o.text.includes("$0.01992–$0.107"),
                ),
              );
              assert.ok(
                details.labels.some(
                  (o) =>
                    o.text.includes("GPT Image 2.6 Flare") &&
                    o.text.includes("$0.01992"),
                ),
              );
              if (state === "active") {
                assert.equal(details.value, "");
                assert.ok(details.hint.includes("$0.01992–$0.107"));
                await page.evaluate(
                  `document.querySelector(${JSON.stringify(selector)}).focus()`,
                );
                await page.key("ArrowDown");
                await page.wait(
                  'window.fixtureImageCalls.some(c=>c.modelId==="gpt-image-flare")',
                );
                await page.wait(
                  `document.querySelector(${JSON.stringify(selector)}).value==="gpt-image-flare"&&!document.querySelector(${JSON.stringify(selector)}).disabled`,
                );
                assert.equal(
                  await page.evaluate("window.fixtureImageCalls.length"),
                  1,
                );
              } else if (state === "stale") {
                assert.equal(details.value, "removed-model");
                assert.ok(
                  details.labels.some(
                    (o) => o.value === "removed-model" && o.disabled,
                  ),
                );
                await page.evaluate(
                  `document.querySelector(${JSON.stringify(selector)}).focus()`,
                );
                await page.key("Home");
                await page.wait(
                  'window.fixtureImageCalls.some(c=>c.method==="PATCH"&&c.modelId===null)',
                );
                await page.wait(
                  `document.querySelector(${JSON.stringify(selector)}).value===""&&!document.querySelector(${JSON.stringify(selector)}).disabled`,
                );
                assert.equal(
                  await page.evaluate("window.fixtureImageCalls.length"),
                  1,
                );
              } else {
                assert.equal(
                  details.value,
                  "gpt-image-flare",
                  "Exact persisted selection retained",
                );
              }
            }
          }
          assert.deepEqual(page.errors, []);
          assert.deepEqual(page.blockedOrigins, []);
          scenarios++;
        } finally {
          await page.close();
        }
      }
    }
  }
  console.log(`Image policy UI fixture: ${scenarios} scenarios passed.`);
} finally {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 150,
  });
}
