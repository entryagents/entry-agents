import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const tmp = await mkdtemp(join(tmpdir(), "entry-gateway-cost-coverage-"));
let browser, server;
const scenarios = [
  { kind: "complete", value: "$0.00", label: "All attempts priced", csv: "0" },
  { kind: "mixed", value: "$0.12", label: "Incomplete coverage", csv: "0.123" },
  { kind: "unknown", value: "—", label: "Coverage unknown", csv: "" },
  {
    kind: "legacy",
    value: "$0.12",
    label: "Coverage unavailable",
    csv: "0.123",
  },
  { kind: "invalid", value: "—", label: "Coverage unavailable", csv: "" },
  { kind: "empty", value: "$0.00", label: "No attempts yet", csv: "0" },
];
const viewports = [
  { width: 320, height: 720, mobile: true },
  { width: 375, height: 812, mobile: true },
  { width: 1440, height: 900, mobile: false },
];
try {
  const build = spawnSync(
    process.env.BUN || "bun",
    [join(import.meta.dirname, "gateway-cost-coverage-build.mjs"), tmp],
    { cwd: resolve(import.meta.dirname, "../.."), stdio: "inherit" },
  );
  if (build.status !== 0) throw new Error("Gateway coverage build failed");
  const mime = {
    "index.html": "text/html",
    "global.css": "text/css",
    "gateway-cost-coverage-fixture.js": "text/javascript",
  };
  server = createServer(async (req, res) => {
    const file =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!Object.hasOwn(mime, file) || req.method !== "GET")
      return res.writeHead(404).end();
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
  for (const viewport of viewports)
    for (const s of scenarios) {
      const page = await createPage(browser, origin, viewport);
      try {
        await page.navigate(
          `/index.html?state=${s.kind}&theme=${viewport.mobile ? "light" : "dark"}`,
        );
        await page.wait(
          `document.querySelector("main").innerText.includes(${JSON.stringify(s.label)})`,
        );
        const card = await page.evaluate(
          `(()=>{const p=[...document.querySelectorAll('main p')].find(e=>e.textContent==='Est. spend');return p?.parentElement?.innerText})()`,
        );
        assert.equal(
          card?.replace(/\s+/g, " ").trim(),
          `Est. spend ${s.value} ${s.label}`,
        );
        const amountCell = await page.evaluate(
          `(()=>{const row=[...document.querySelectorAll('main tr')].find(e=>e.innerText.includes('2026-12-29'));return row?.lastElementChild?.innerText})()`,
        );
        assert.ok(amountCell?.includes(s.value));
        if (!["complete", "empty"].includes(s.kind))
          assert.ok(amountCell.includes(s.label));
        // Observe exact downloaded blob bytes without actually saving a file.
        await page.evaluate(
          `(()=>{window.coverageCsv=null;URL.createObjectURL=blob=>{blob.text().then(s=>window.coverageCsv=s);return 'blob:fixture'};URL.revokeObjectURL=()=>{};HTMLAnchorElement.prototype.click=function(){};[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Export CSV').click()})()`,
        );
        await page.wait("typeof window.coverageCsv === 'string'");
        const csv = await page.evaluate("window.coverageCsv");
        assert.ok(csv.includes("estimated_spend_usd,estimate_coverage"));
        assert.ok(
          csv
            .split("\n")
            .find((r) => r.startsWith("2026-12-29,"))
            .endsWith(`,${s.csv},${s.label}`),
        );
        if (s.kind === "mixed") {
          assert.ok(
            csv
              .split("\n")
              .find((r) => r.startsWith("2026-12-28,"))
              .endsWith(",,Coverage unknown"),
          );
          // The default request chart has a tooltip for the unknown-cost day.
          if (!viewport.mobile) {
            const rect = await page.evaluate(
              `(()=>{const chart=document.querySelector('.recharts-wrapper');chart.scrollIntoView({block:'center'});const r=chart.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
            );
            await page.send("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: rect.x,
              y: rect.y,
            });
            await page.wait(
              "document.querySelector('.recharts-tooltip-wrapper')?.innerText.includes('Coverage unknown')",
            );
            assert.ok(
              !(
                await page.evaluate(
                  "document.querySelector('.recharts-tooltip-wrapper').innerText",
                )
              ).includes("$0.00"),
            );
          }
          await page.evaluate(
            `[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Daily estimate').click()`,
          );
          await page.wait(
            "document.querySelector('.recharts-area-area')?.getAttribute('d')",
          );
          const path = await page.evaluate(
            "document.querySelector('.recharts-area-area').getAttribute('d')",
          );
          assert.ok(
            (path.match(/M/g) || []).length >= 2,
            `unknown middle day must break estimate area, got ${path}`,
          );
        }
        await page.evaluate(
          `[...document.querySelectorAll('[role=tab]')].find(e=>e.textContent.includes('Providers & breakers')).focus()`,
        );
        await page.key("Enter");
        await page.wait(
          "document.querySelector('main').innerText.includes('Per-provider breakdown')",
        );
        const provider = await page.evaluate(
          `(()=>{const row=[...document.querySelectorAll('main tr')].find(e=>e.innerText.includes('fixture'));return row?.innerText})()`,
        );
        assert.ok(provider?.includes(s.value));
        if (!["complete", "empty"].includes(s.kind))
          assert.ok(provider.includes(s.label));
        assert.ok(
          await page.evaluate(
            "document.documentElement.scrollWidth <= innerWidth + 1",
          ),
          "page must not overflow horizontally",
        );
        assert.deepEqual(page.errors, []);
        assert.deepEqual(page.blockedOrigins, []);
        console.log(
          JSON.stringify({
            viewport: viewport.width,
            state: s.kind,
            card,
            amountCell,
            passes: true,
          }),
        );
      } finally {
        await page.close();
      }
    }
  console.log("18 actual mobile/desktop Gateway coverage cases passed");
} finally {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve) ?? resolve());
  await rm(tmp, { recursive: true, force: true });
}
