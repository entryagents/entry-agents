// Opt-in local settings route contract. Uses the existing CDP driver.
import assert from "node:assert/strict";
import { assertSettingsNavigationLabel } from "./settings-heading-contract.mjs";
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
  "admin-safety-fixture.js": "text/javascript",
};
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "admin-safety-build.mjs"), work],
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
  const scenarios = [
    ...viewports.flatMap((v) =>
      ["chats", "danger", "sandboxes"].map((screen) => ({
        v,
        state: "ready",
        screen,
      })),
    ),
    ...["provider-partial", "provider-unavailable"].map((state) => ({
      v: viewports[0],
      state,
      screen: "sandboxes",
    })),
    ...["chats", "danger", "sandboxes"].map((screen) => ({
      v: viewports[0],
      state: "denied",
      screen,
    })),
  ];
  for (const { v, state, screen } of process.argv.includes("--danger-only")
    ? scenarios.filter((x) => x.screen === "danger")
    : process.argv.includes("--sandboxes-only")
      ? scenarios.filter((x) => x.screen === "sandboxes")
      : scenarios) {
    const page = await createPage(browser, origin, v);
    try {
      const query = new URLSearchParams({
        state,
        screen,
        theme: v.mobile ? "light" : "dark",
      });
      await page.navigate("/index.html?" + query);
      if (state === "denied")
        await page.wait(
          'document.querySelector("main")?.innerText.includes("404")',
        );
      else if (screen === "chats") {
        await page.wait(
          '[...document.querySelectorAll("main [role=tab]")].some(e=>e.textContent.includes("Sandbox & recovery ops"))',
        );
        await page.evaluate(
          '[...document.querySelectorAll("main [role=tab]")].find(e=>e.textContent.includes("Sandbox & recovery ops")).focus()',
        );
        await page.key("Enter");
        await page.wait(
          'document.querySelector("main")?.innerText.includes("Agent operations and capacity recovery")',
        );
      } else if (screen === "sandboxes")
        await page.wait(
          'document.querySelector("main")?.innerText.includes("Live Boxd machines")',
        );
      else
        await page.wait(
          'document.querySelector("main")?.innerText.includes("Infrastructure maintenance")',
        );
      if (screen === "sandboxes" && state !== "denied") {
        await page.wait(
          state === "provider-unavailable"
            ? 'document.querySelector("main")?.innerText.includes("Provider telemetry unavailable")'
            : state === "provider-partial"
              ? 'document.querySelector("main")?.innerText.includes("Partial ledger")'
              : 'document.querySelector("main")?.innerText.includes("Posted Boxd charges") && document.querySelector("main")?.innerText.includes("EUR")',
        );
      }
      const data = await page.evaluate(
        `(()=>{const main=document.querySelector("main");return {text:main.innerText,bodyOverflow:document.documentElement.scrollWidth>innerWidth,mainOverflow:main.scrollWidth>main.clientWidth,buttons:[...main.querySelectorAll("button")].filter(e=>e.getClientRects().length).map(e=>({text:e.textContent.trim(),disabled:e.disabled})),calls:window.fixtureCalls};})()`,
      );
      assert.equal(page.errors.length, 0, page.errors.join(" "));
      assert.equal(page.blockedOrigins.length, 0);
      assert.ok(data.calls.every((x) => x.method === "GET"));
      if (state === "denied")
        assert.ok(!data.calls.some((x) => x.url.startsWith("/api/admin/")));
      if (!baseline && state === "ready") {
        await assertSettingsNavigationLabel(page, v, "Admin");
      }
      if (!baseline && state === "ready" && screen !== "sandboxes") {
        assert.ok(
          !data.buttons.some(
            (x) =>
              /Purge all|Reconcile stale|Purge sandboxes|Reconcile runs/.test(
                x.text,
              ) && !x.disabled,
          ),
        );
        assert.ok(data.text.includes("Blanket reconciliation is disabled"));
        assert.ok(data.text.includes("Bulk deletion is disabled"));
      }
      if (!baseline && state === "ready" && screen === "sandboxes") {
        assert.ok(
          !data.buttons.some(
            (x) =>
              /Purge orphaned VMs|Purge all snapshots/.test(x.text) &&
              !x.disabled,
          ),
        );
        assert.ok(
          data.text.includes(
            "Bulk snapshot and orphaned VM deletion is disabled",
          ),
        );
        assert.equal(
          data.buttons.filter((x) => x.text === "Delete" && !x.disabled).length,
          1,
        );
        assert.ok(
          data.text.includes("Metered estimate") &&
            data.text.includes("Posted Boxd charges") &&
            data.text.includes("Entry overflow booked"),
        );
        assert.ok(!data.text.includes("Projected monthly infra"));
        const diagnostic =
          '[...document.querySelectorAll("details")].find(e=>e.querySelector("summary")?.textContent.includes("Retained workspace references"))';
        assert.equal(await page.evaluate(`${diagnostic}?.open`), false);
        await page.evaluate(`${diagnostic}.querySelector("summary").focus()`);
        await page.key("Enter");
        await page.wait(`${diagnostic}?.open`);
        const detailsText = await page.evaluate(`${diagnostic}.innerText`);
        assert.ok(detailsText.includes("1 / 19"));
        assert.ok(detailsText.includes("Plan cap: 6 VMs / 8 vCPUs"));
        assert.ok(detailsText.includes("Unknown size"));
        assert.ok(detailsText.includes("Retired refs"));
        assert.ok(detailsText.includes("Protected host reference"));
        assert.ok(detailsText.includes("not verified deleted"));
        assert.ok(
          await page.evaluate(
            "document.documentElement.scrollWidth <= window.innerWidth",
          ),
        );
        await page.key("Enter");

        assert.ok(
          data.buttons.some((x) => x.text === "Protected" && x.disabled),
        );
        assert.ok(
          data.text.includes("Verification required") &&
            data.text.includes("Protected"),
        );
      }
      if (state === "ready" && screen === "danger") {
        const labels = ["Vercel", "GitHub"];
        assert.equal(
          data.buttons.filter((x) => x.text === "Revoke" && !x.disabled).length,
          2,
        );
        for (let i = 0; i < labels.length; i++) {
          await page.evaluate(
            `[...document.querySelectorAll("main button")].filter(b=>b.textContent.trim()==="Revoke")[${i}].focus()`,
          );
          await page.key("Enter");
          await page.wait(
            `document.querySelector("[role=dialog]")?.innerText.includes("Revoke all ${labels[i]} tokens?")`,
          );
          await page.key("Escape");
          await page.wait('!document.querySelector("[role=dialog]")');
        }
      }
      assert.ok(
        (await page.evaluate("window.fixtureCalls")).every(
          (x) => x.method === "GET",
        ),
      );
      if (artifact)
        await writeFile(
          join(artifact, `${screen}-${state}-${v.width}.png`),
          await page.screenshot(),
        );
      report.push({ width: v.width, screen, state, ...data });
      console.log(
        JSON.stringify({
          width: v.width,
          state,
          screen,
          buttons: data.buttons,
          text: data.text.slice(-600),
          overflow: data.bodyOverflow || data.mainOverflow,
        }),
      );
    } finally {
      await page.close();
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
  await rm(tmp, { recursive: true, force: true });
}
