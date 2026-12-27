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
  "admin-metrics-fixture.js": "text/javascript",
};
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "admin-metrics-build.mjs"), work],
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
  const screens = [
    "overview",
    "chats",
    "workflows",
    "sandboxes",
    "models",
    "gateway",
  ];
  const scenarios = [
    ...viewports.flatMap((v) =>
      screens.map((screen) => ({ v, state: "ready", screen })),
    ),
    ...screens.map((screen) => ({ v: viewports[0], state: "error", screen })),
    { v: viewports[0], screen: "gateway", state: "gateway-hang" },
    ...viewports.flatMap((v) => [
      { v, screen: "models", state: "policy-partial" },
      { v, screen: "models", state: "policy-unset" },
      { v, screen: "gateway", state: "gateway-partial" },
      { v, screen: "gateway", state: "gateway-stale" },
      { v, screen: "gateway", state: "gateway-invalid" },
      { v, screen: "gateway", state: "gateway-db" },
      { v, screen: "gateway", state: "gateway-zero" },
      { v, screen: "sandboxes", state: "policy-partial" },
    ]),
    ...[
      "loading",
      "empty",
      "partial",
      "stale",
      "filter-error",
      "filter-race",
    ].map((state) => ({ v: viewports[0], state, screen: "chats" })),
    { v: viewports[0], state: "denied", screen: "chats" },
    ...viewports.flatMap((v) => [
      { v, state: "quick-jump", screen: "overview" },
      { v, state: "nav-context", screen: "overview" },
      { v, state: "legacy-tab", screen: "overview" },
    ]),
  ];
  for (const { v, state, screen } of process.argv.includes(
    "--gateway-timeout-only",
  )
    ? scenarios.filter((x) => x.state === "gateway-hang")
    : process.argv.includes("--chats-only")
      ? scenarios.filter((x) => x.screen === "chats")
      : process.argv.includes("--nav-only")
        ? scenarios.filter(
            (x) =>
              x.state === "ready" ||
              ["quick-jump", "nav-context", "legacy-tab"].includes(x.state),
          )
        : process.argv.includes("--gateway-source-only")
          ? scenarios.filter((x) =>
              ["gateway-db", "gateway-zero"].includes(x.state),
            )
          : process.argv.includes("--telemetry-only")
            ? scenarios.filter(
                (x) =>
                  [
                    "policy-partial",
                    "policy-unset",
                    "gateway-partial",
                    "gateway-stale",
                    "gateway-invalid",
                  ].includes(x.state) ||
                  (x.state === "error" &&
                    ["gateway", "models", "overview", "sandboxes"].includes(
                      x.screen,
                    )),
              )
            : scenarios) {
    const page = await createPage(browser, origin, v);
    try {
      const query = new URLSearchParams({
        state,
        screen,
        theme: v.mobile ? "light" : "dark",
      });
      if (screen === "overview") {
        if (state === "legacy-tab") query.set("tab", "feed");
        else query.set("section", "live");
      }
      await page.navigate("/index.html?" + query);
      await page.wait(
        'document.querySelector("main")?.innerText.includes("Admin")||document.querySelector("main")?.innerText.includes("404")',
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      const pressButton = async (name) => {
        await page.evaluate(
          `[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()===${JSON.stringify(name)}).focus()`,
        );
        await page.key("Enter");
      };
      if (screen === "gateway" && state === "gateway-hang") {
        await page.wait(
          'document.querySelector("main").innerText.includes("Partial update")&&document.querySelector("main").innerText.includes("health: unavailable")',
          11000,
        );
        assert.ok(
          /Upstream attempts\s+123/.test(
            await page.evaluate('document.querySelector("main").innerText'),
          ),
        );
        await page.evaluate("window.fixtureRecover()");
        await pressButton("Refresh");
        await page.wait(
          'document.querySelector("main").innerText.includes("Connected")&&!document.querySelector("main").innerText.includes("health: unavailable")',
        );
      }
      if (screen === "gateway" && state === "gateway-stale") {
        await page.wait(
          'document.querySelector("main").innerText.includes("Connected")',
        );
        await page.evaluate("window.fixtureGatewayPartial()");
        await pressButton("Refresh");
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (
        screen === "gateway" &&
        ["gateway-db", "gateway-zero"].includes(state) &&
        !baseline
      ) {
        const content = await page.evaluate(
          'document.querySelector("main").innerText',
        );
        if (state === "gateway-db") {
          assert.ok(
            content.includes("Database aggregate: historical totals only"),
          );
          assert.ok(
            content.includes("Partial update") &&
              content.includes("health: unavailable") &&
              content.includes("routes: unavailable") &&
              content.includes("models: unavailable"),
          );
          assert.ok(
            /Upstream attempts\s+123/.test(content) &&
              content.includes("— in-flight · — streams"),
          );
          await page.evaluate(
            '[...document.querySelectorAll("[role=tab]")].find(e=>e.textContent.includes("Providers & breakers")).focus()',
          );
          await page.key("Enter");
          await page.wait(
            'document.querySelector("main").innerText.includes("Circuit breaker status unavailable")',
          );
          assert.ok(
            !(await page.evaluate(
              'document.querySelector("main").innerText.includes("All circuits closed and healthy")',
            )),
          );
        } else {
          assert.ok(
            content.includes("Connected") &&
              /Upstream attempts\s+0/.test(content) &&
              /Est. spend\s+\$0.00/.test(content) &&
              content.includes("No attempts yet"),
          );
          assert.ok(
            content.includes("0 in-flight · 0 streams") &&
              !content.includes("Database aggregate"),
          );
        }
      }
      if (
        screen === "models" &&
        ["policy-partial", "policy-unset", "error"].includes(state)
      ) {
        const values = await page.evaluate(
          `["Chat title model","Free tier model"].map(label=>{const el=document.querySelector('[aria-label="'+label+'"]');return {text:el.innerText,disabled:el.disabled}})`,
        );
        console.log("model selectors", JSON.stringify(values));
        if (!baseline) {
          assert.ok(
            values.every((x) => x.disabled === (state !== "policy-unset")),
          );
          if (state === "policy-unset")
            assert.ok(
              values[0].text.includes("Default") &&
                values[1].text.includes("None"),
            );
          else assert.ok(values.every((x) => x.text === "Unavailable"));
          if (state === "policy-partial") {
            await page.evaluate("window.fixtureRecover()");
            await pressButton("Retry chat title model");
            await pressButton("Retry free tier model");
            await page.wait(
              `["Chat title model","Free tier model"].every(label=>{const el=document.querySelector('[aria-label="'+label+'"]');return !el.disabled&&el.innerText.includes("fixture/model")})`,
            );
          }
        }
      }
      if (
        screen === "gateway" &&
        [
          "gateway-partial",
          "gateway-stale",
          "gateway-invalid",
          "error",
        ].includes(state)
      ) {
        const content = await page.evaluate(
          'document.querySelector("main").innerText',
        );
        console.log("gateway", content.slice(0, 1300));
        if (!baseline) {
          if (state === "gateway-stale")
            assert.ok(
              content.includes("metrics: stale") &&
                content.includes("routes: stale"),
            );
          else
            assert.ok(
              !content.includes("No attempts yet") &&
                /Upstream attempts\s+—/.test(content) &&
                /Est. spend\s+—/.test(content),
            );
          if (state === "error")
            assert.ok(content.includes("All gateway endpoints failed"));
          else if (state !== "gateway-stale")
            assert.ok(
              content.includes("metrics: unavailable") &&
                content.includes("Partial update"),
            );
          await page.evaluate("window.fixtureRecover()");
          await pressButton("Refresh");
          await page.wait(
            'document.querySelector("main").innerText.includes("Connected")&&!document.querySelector("main").innerText.includes("metrics: unavailable")',
          );
        }
      }
      if (screen === "sandboxes" && state === "policy-partial" && !baseline) {
        await page.wait(
          'document.querySelector("main").innerText.includes("Sandbox policy unavailable")',
        );
        assert.ok(
          !(await page.evaluate(
            'document.querySelector("main").innerText.includes("Save policy")',
          )),
        );
        await page.evaluate("window.fixtureRecover()");
        await pressButton("Retry policy");
        await page.wait(
          'document.querySelector("main").innerText.includes("Save policy")',
        );
      }
      if (screen === "overview" && state === "error" && !baseline)
        assert.ok(
          (
            await page.evaluate('document.querySelector("main").innerText')
          ).includes("Telemetry unavailable"),
        );
      if (
        screen === "chats" &&
        (state === "stale" ||
          state === "filter-error" ||
          state === "filter-race")
      ) {
        await page.wait(
          'document.querySelector("main").innerText.includes("Fixture all chat")',
        );
        const button = async (name) => {
          await page.evaluate(
            `[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()===${JSON.stringify(name)}).focus()`,
          );
          await page.key("Enter");
        };
        if (state === "stale") {
          await page.evaluate("window.fixtureFail()");
          await button("Refresh");
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (state === "filter-error") {
          await button("failed");
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (state === "filter-race") {
          await button("active");
          await new Promise((resolve) => setTimeout(resolve, 30));
          await button("failed");
          await new Promise((resolve) => setTimeout(resolve, 900));
        }
      }
      let navigationResult = null;
      if (state === "quick-jump") {
        await page.evaluate('document.querySelector("main input").focus()');
        await page.wait(
          '[...document.querySelectorAll("main button")].some(b=>b.textContent.includes("Live feed")&&b.textContent.includes("Real-time platform activity"))',
        );
        await page.evaluate(
          '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("Live feed")&&b.textContent.includes("Real-time platform activity")).focus()',
        );
        await page.key("Enter");
        await new Promise((resolve) => setTimeout(resolve, 100));
        navigationResult = await page.evaluate(
          `({href:window.fixtureNavigation.at(-1),selected:document.querySelector('[aria-label="Telemetry table groups"] [aria-selected=true]')?.textContent})`,
        );
      }
      if (state === "legacy-tab")
        navigationResult = await page.evaluate(
          `({selected:document.querySelector('[aria-label="Telemetry table groups"] [aria-selected=true]')?.textContent})`,
        );
      if (state === "nav-context") {
        navigationResult = await page.evaluate(
          `(()=>{const main=document.querySelector("main");main.scrollTop=100;return {before:main.scrollTop,documentBefore:document.scrollingElement.scrollTop}})()`,
        );
        await page.evaluate(
          'window.fixtureSetAdminPath("/settings/admin/gateway")',
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        Object.assign(
          navigationResult,
          await page.evaluate(
            `(()=>{const main=document.querySelector("main"),link=[...main.querySelectorAll("a")].find(e=>e.getAttribute("href")==="/settings/admin/gateway"&&e.parentElement.className.includes("overflow-x-auto"));const a=link.getBoundingClientRect(),p=link.parentElement.getBoundingClientRect();return {after:main.scrollTop,documentAfter:document.scrollingElement.scrollTop,visible:a.left>=p.left-1&&a.right<=p.right+1,active:link.getAttribute("aria-current")}})()`,
          ),
        );
      }
      const data = await page.evaluate(
        `(()=>{const main=document.querySelector("main"),path=location.search.includes("screen=overview")?"/settings/admin":"/settings/admin/"+new URLSearchParams(location.search).get("screen"),active=[...main.querySelectorAll("a[href]")].find(e=>e.getAttribute("href")===path&&e.parentElement.className.includes("overflow-x-auto"));const a=active?.getBoundingClientRect(),p=active?.parentElement.getBoundingClientRect();return {text:main.innerText,bodyOverflow:document.documentElement.scrollWidth>innerWidth,mainOverflow:main.scrollWidth>main.clientWidth,navVisible:active? a.left>=p.left-1&&a.right<=p.right+1:null,navCurrent:active?.getAttribute("aria-current"),buttons:[...main.querySelectorAll("button")].filter(e=>e.getClientRects().length).map(e=>({text:e.textContent.trim(),disabled:e.disabled})),calls:window.fixtureCalls};})()`,
      );
      assert.equal(page.errors.length, 0, page.errors.join(" "));
      assert.equal(page.blockedOrigins.length, 0);
      assert.ok(data.calls.every((x) => x.method === "GET"));
      if (artifact)
        await writeFile(
          join(artifact, `${screen}-${state}-${v.width}.png`),
          await page.screenshot(),
        );
      if (!baseline) assert.ok(!data.bodyOverflow && !data.mainOverflow);
      if (!baseline && state === "ready") {
        assert.equal(data.navVisible, true);
        assert.equal(data.navCurrent, "page");
        assert.deepEqual(
          await page.evaluate(
            `[...document.querySelectorAll('nav[aria-label="Admin navigation"] a')].map(e=>e.getAttribute("href"))`,
          ),
          [
            "/settings/admin",
            "/settings/admin/deals",
            "/settings/admin/sandboxes",
            "/settings/admin/workflows",
            "/settings/admin/automations",
            "/settings/admin/subscriptions",
            "/settings/admin/chats",
            "/settings/admin/feedback",
            "/settings/admin/users",
            "/settings/admin/models",
            "/settings/admin/gateway",
            "/settings/admin/danger",
          ],
        );
      }
      if (!baseline && state === "quick-jump")
        assert.deepEqual(navigationResult, {
          href: "/settings/admin?section=feed",
          selected: "Live feed",
        });
      if (!baseline && state === "legacy-tab")
        assert.equal(navigationResult.selected, "Live feed");
      if (!baseline && state === "nav-context") {
        assert.equal(navigationResult.visible, true);
        assert.equal(navigationResult.active, "page");
        assert.equal(navigationResult.before, navigationResult.after);
        assert.equal(
          navigationResult.documentBefore,
          navigationResult.documentAfter,
        );
      }

      if (!baseline && screen === "chats") {
        if (state === "error") {
          assert.ok(data.text.includes("Chat metrics unavailable"));
          assert.ok(data.text.includes("Sandbox capacity unavailable"));
          assert.ok(!/Active turns\s+0/.test(data.text));
          assert.ok(!data.text.includes("0 workflow runs"));
          assert.ok(!data.text.includes("No chats match this filter"));
        }
        if (state === "loading")
          assert.ok(
            !/Active turns\s+0/.test(data.text) &&
              !data.text.includes("No chats match this filter"),
          );
        if (state === "empty")
          assert.ok(
            /Active turns\s+0/.test(data.text) &&
              data.text.includes("0 workflow runs") &&
              data.text.includes("No chats match this filter"),
          );
        if (state === "partial")
          assert.ok(
            data.text.includes("Sandbox capacity unavailable") &&
              /Active turns\s+3/.test(data.text) &&
              data.text.includes("Fixture all chat"),
          );
        if (state === "stale")
          assert.ok(
            data.text.includes("Showing previously loaded chat metrics") &&
              data.text.includes(
                "Showing previously loaded sandbox capacity",
              ) &&
              data.text.includes("Fixture all chat") &&
              !data.buttons.some((x) => x.text === "Export CSV" && !x.disabled),
          );
        if (state === "filter-error")
          assert.ok(
            data.text.includes("Chat metrics unavailable") &&
              !data.text.includes("Fixture all chat") &&
              !data.text.includes("No chats match this filter") &&
              !data.buttons.some((x) => x.text === "Export CSV" && !x.disabled),
          );
        if (state === "filter-race")
          assert.ok(
            data.text.includes("Fixture failed chat") &&
              !data.text.includes("Fixture active chat"),
          );
        if (state === "filter-error" || state === "filter-race")
          assert.equal(
            data.calls.filter((x) => x.url === "/api/admin/sandboxes").length,
            1,
          );
        if (["error", "partial", "stale", "filter-error"].includes(state)) {
          await page.evaluate(
            `window.fixtureRecover();[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Retry").focus()`,
          );
          await page.key("Enter");
          const title =
            state === "filter-error"
              ? "Fixture failed chat"
              : "Fixture all chat";
          await page.wait(
            `document.querySelector("main").innerText.includes(${JSON.stringify(title)})&&!document.querySelector("main").innerText.includes("unavailable")&&!document.querySelector("main").innerText.includes("Showing previously loaded")&&[...document.querySelectorAll("main button")].some(b=>b.textContent.trim()==="Export CSV"&&!b.disabled)`,
          );
          assert.ok(
            (await page.evaluate("window.fixtureCalls")).every(
              (x) => x.method === "GET",
            ),
          );
          assert.ok(
            await page.evaluate(
              '[...document.querySelectorAll("main button")].some(b=>b.textContent.trim()==="Export CSV"&&!b.disabled)',
            ),
          );
        }
        if (state === "denied")
          assert.ok(
            data.text.includes("404") &&
              !data.calls.some((x) => x.url.startsWith("/api/admin/")),
          );
      }
      report.push({ width: v.width, screen, state, navigationResult, ...data });
      console.log(
        JSON.stringify({
          width: v.width,
          screen,
          state,
          overflow: data.bodyOverflow || data.mainOverflow,
          navigationResult,
          navVisible: data.navVisible,
          navCurrent: data.navCurrent,
          text: data.text.slice(0, 650),
          tail: data.text.slice(-350),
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
