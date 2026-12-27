// Opt-in local settings route contract. Uses the existing CDP driver.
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
    ...viewports.map((v) => ({ v, state: "ready" })),
    { v: viewports[0], state: "denied" },
  ];
  for (const { v, state } of scenarios) {
    const page = await createPage(browser, origin, v);
    try {
      const query = new URLSearchParams({
        state,
        theme: v.mobile ? "light" : "dark",
      });
      await page.navigate("/index.html?" + query);
      if (state === "denied")
        await page.wait(
          'document.querySelector("main")?.innerText.includes("404")',
        );
      else {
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
        assert.ok(
          !data.buttons.some(
            (x) => /Purge all|Reconcile stale/.test(x.text) && !x.disabled,
          ),
        );
        assert.ok(data.text.includes("Blanket reconciliation is disabled"));
        assert.ok(data.text.includes("Bulk deletion is disabled"));
      }
      if (artifact)
        await writeFile(
          join(artifact, `${state}-${v.width}.png`),
          await page.screenshot(),
        );
      report.push({ width: v.width, state, ...data });
      console.log(
        JSON.stringify({
          width: v.width,
          state,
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
