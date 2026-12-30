import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const tmp = await mkdtemp(join(tmpdir(), "entry-snap-pilot-ui-"));
const root = resolve(import.meta.dirname, "../..");
let browser,
  scenarios = 0,
  server;
try {
  const build = spawnSync(
    process.env.BUN || "bun",
    [join(import.meta.dirname, "snap-pilot-build.mjs"), tmp],
    { cwd: root, stdio: "inherit" },
  );
  if (build.status !== 0) throw new Error("Fixture build failed");
  const mime = {
    "index.html": "text/html",
    "global.css": "text/css",
    "snap-pilot-fixture.js": "text/javascript",
  };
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
    { width: 1440, height: 900, mobile: false },
  ]) {
    for (const state of [
      "ready",
      "revoke-stale",
      "revoke-failed",
      "other",
      "normal",
      "managed",
      "off",
      "revokable-off",
      "auth-error",
      "global",
    ]) {
      const page = await createPage(browser, origin, viewport);
      try {
        await page.navigate("/?state=" + state);
        await page.wait(
          'window.fixtureCalls?.some(c=>c.url==="/api/models") && document.querySelector("[data-composer-model]")',
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        const open = async () => {
          await page.evaluate(
            'document.querySelector("[data-composer-model]").click()',
          );
          await page.wait('document.querySelector("[cmdk-item]")');
        };
        const clickText = async (text) =>
          page.evaluate(
            `[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`,
          );
        const optionText = () =>
          page.evaluate(
            '[...document.querySelectorAll("[cmdk-item]")].map(e=>e.innerText).join(" | ")',
          );
        if (state === "ready") {
          assert.ok(
            await page.evaluate(
              `Boolean(document.querySelector('[aria-label="Snap decision pilot"]'))`,
            ),
          );
          await clickText("Allow training export");
          await page.wait(
            'document.querySelector("main").innerText.includes("Revoke data consent")',
          );
          assert.match(
            await page.evaluate('document.querySelector("main").innerText'),
            /Enable pilot/,
          );
          await clickText("Revoke data consent");
          await page.wait(
            'document.querySelector("main").innerText.includes("Allow training export")',
          );
          await clickText("Enable pilot");
          await page.wait(
            'document.querySelector("main").innerText.includes("Revoke consent")',
          );
          await open();
          assert.match(await optionText(), /Auto preview/);
          assert.match(await optionText(), /Decision only/);
          await page.evaluate(
            '[...document.querySelectorAll("[cmdk-item]")].find(e=>e.innerText.includes("Auto preview")).click()',
          );
          await page.wait(
            'document.querySelector("[data-fixture-value]").textContent==="auto"',
          );
          assert.match(
            await page.evaluate(
              'document.querySelector("[data-composer-model]").getAttribute("aria-label")',
            ),
            /Auto preview/,
          );
          await clickText("Revoke consent");
          await page.wait(
            'document.querySelector("main").innerText.includes("Enable pilot") && document.querySelector("[data-fixture-value]").textContent==="fixture/model"',
          );
          await open();
          assert.doesNotMatch(await optionText(), /Auto preview/);
          const mutations = await page.evaluate(
            'window.fixtureCalls.filter(c=>c.method==="PATCH").map(c=>c.body)',
          );
          assert.deepEqual(mutations, [
            { trainingConsent: "atlas-own-native-decisions-v1" },
            { trainingConsent: "disabled" },
            { consent: "coarse-state-shadow-v1" },
            { consent: "disabled" },
          ]);
        } else if (state === "revoke-stale" || state === "revoke-failed") {
          await open();
          assert.match(await optionText(), /Auto preview/);
          await clickText("Revoke consent");
          await page.wait(
            'document.querySelector("[cmdk-item]") && ![...document.querySelectorAll("[cmdk-item]")].some(e=>e.innerText.includes("Auto preview"))',
          );
          await page.wait("window.fixtureRevocationCatalogSettled===true");
          await new Promise((resolve) => setTimeout(resolve, 350));
          assert.ok(
            await page.evaluate(
              'Boolean(document.querySelector("[cmdk-item]"))',
            ),
            "picker must remain open",
          );
          assert.doesNotMatch(await optionText(), /Auto preview/);
          assert.equal(
            await page.evaluate(
              'document.querySelector("[data-fixture-preview]").textContent',
            ),
            "none",
          );
          if (state === "revoke-stale") {
            await page.evaluate(
              'window.fixtureSwitchAccount("unrelated-account")',
            );
            await page.wait(
              `!document.querySelector('[aria-label="Snap decision pilot"]')`,
            );
            assert.doesNotMatch(await optionText(), /Auto preview/);
            await page.evaluate('window.fixtureSwitchAccount("pilot-owner")');
            await page.wait(
              'document.querySelector("main").innerText.includes("Enable pilot")',
            );
            assert.doesNotMatch(await optionText(), /Auto preview/);
          }
          await clickText("Enable pilot");
          await page.wait(
            '[...document.querySelectorAll("[cmdk-item]")].some(e=>e.innerText.includes("Auto preview"))',
          );
        } else if (state === "revokable-off") {
          assert.match(
            await page.evaluate('document.querySelector("main").innerText'),
            /Consent saved; preview is currently unavailable/,
          );
          await clickText("Revoke consent");
          await clickText("Revoke data consent");
          await page.wait(
            `!document.querySelector('[aria-label="Snap decision pilot"]')`,
          );
          await open();
          assert.doesNotMatch(await optionText(), /Auto preview/);
        } else {
          await open();
          assert.doesNotMatch(await optionText(), /Auto preview/);
          if (state === "global")
            assert.match(await optionText(), /Smart route/);
          else assert.doesNotMatch(await optionText(), /Smart route/);
          if (["normal", "other", "off", "auth-error"].includes(state))
            assert.equal(
              await page.evaluate(
                `Boolean(document.querySelector('[aria-label="Snap decision pilot"]'))`,
              ),
              false,
            );
        }
        if (
          ["normal", "other", "off", "auth-error", "revokable-off"].includes(
            state,
          )
        )
          assert.equal(
            await page.evaluate(
              `Boolean(document.querySelector('[aria-label="ATLAS data consent"]'))`,
            ),
            false,
          );
        assert.equal(
          await page.evaluate(
            "document.documentElement.scrollWidth<=innerWidth+1",
          ),
          true,
        );
        assert.equal(page.blockedOrigins.length, 0);
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        scenarios++;
        console.log(`PASS ${viewport.width}px ${state}`);
      } finally {
        await page.close();
      }
    }
  }
  console.log(`${scenarios} actual Chromium pilot scenarios passed`);
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { force: true, recursive: true });
}
