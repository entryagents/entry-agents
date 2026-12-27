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
    ]) {
      const page = await createPage(browser, origin, viewport);
      try {
        await page.navigate(
          `/?screen=${screen}&state=${state}&theme=${viewport.mobile ? "light" : "dark"}`,
        );
        await page.wait(
          screen === "admin"
            ? 'document.querySelector("main").innerText.includes("Enabled models")'
            : 'document.querySelector("main").innerText.includes("Plan default")',
        );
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
        if (state === "ready") {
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
        if (state === "ready" && process.env.IMAGE_POLICY_SCREENSHOTS_DIR) {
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
          assert.ok(
            text.includes(
              state === "active"
                ? "Agent-generated images"
                : "Gateway image generation paused.",
            ) && text.includes("existing credit balance"),
          );
          if (state === "ready") {
            assert.ok(text.includes("$0.01992–$0.107"));
            assert.ok(
              await page.evaluate(
                '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("GPT Image 2.6 Flare")).disabled',
              ),
            );
            await page.evaluate(
              '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("GPT Image 2.6 Flare")).click()',
            );
            assert.equal(
              await page.evaluate("window.fixtureImageCalls.length"),
              0,
            );
          } else if (state === "active") {
            await page.evaluate(
              '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("GPT Image 2.6 Flare")).click()',
            );
            await page.wait(
              'window.fixtureImageCalls.some(c=>c.modelId==="gpt-image-flare")',
            );
            await page.wait(
              '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("GPT Image 2.6 Flare")).getAttribute("aria-pressed")==="true"',
            );
          } else if (state === "stale") {
            assert.ok(text.includes("Saved model unavailable."));
            await page.evaluate(
              '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("Plan default")).click()',
            );
            await page.wait(
              'window.fixtureImageCalls.some(c=>c.method==="PATCH"&&c.modelId===null)',
            );
          } else if (state === "denied")
            assert.ok(text.includes("Not included on your plan."));
          else assert.ok(text.includes("Catalog unavailable."));
        }
        assert.deepEqual(page.errors, []);
        assert.deepEqual(page.blockedOrigins, []);
        scenarios++;
      } finally {
        await page.close();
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
