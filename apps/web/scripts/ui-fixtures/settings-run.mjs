// Opt-in local settings route contract. Uses the existing CDP driver.
import assert from "node:assert/strict";
import { assertSettingsHeading } from "./settings-heading-contract.mjs";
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
const routes = ["connections", "mcp-servers", "secrets", "plugins", "skills"];
const mime = {
  "index.html": "text/html",
  "global.css": "text/css",
  "settings-fixture.js": "text/javascript",
};
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "settings-build.mjs"), work],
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
      routes.map((path) => ({ v, path, state: "ready" })),
    ),
    ...["empty", "loading", "error", "partial"].flatMap((state) =>
      ["skills", "secrets"].map((path) => ({ v: viewports[0], path, state })),
    ),
    { v: viewports[0], path: "connections", state: "denied" },
    ...[viewports[1], viewports[2]].flatMap((v) =>
      [
        "denied",
        "empty",
        "loading",
        "error",
        "unconfigured",
        "invalid",
        "search-pending",
        "expired-denied",
        "expired-unconfigured",
      ].map((state) => ({ v, path: "connections", state })),
    ),
  ];
  for (const { v, path, state } of scenarios) {
    const page = await createPage(browser, origin, v);
    try {
      const query = new URLSearchParams({
        path: `/settings/${path}`,
        state,
        theme: v.mobile ? "light" : "dark",
      });
      await page.navigate("/index.html?" + query);
      await page.wait(
        'document.querySelector("main h1") && window.fixtureCalls?.some(x=>x.url==="/api/auth/info")',
      );
      // Loading fixture intentionally never resolves feature APIs, auth does.
      await new Promise((resolve) => setTimeout(resolve, 250));
      const data = await page.evaluate(
        `(()=>{const main=document.querySelector("main"),h=main.querySelector("h1"),nav=main.querySelector('nav[aria-label="Stack and tools navigation"],nav[aria-label="Extensions navigation"]');const box=e=>{const r=e.getBoundingClientRect();return {width:Math.round(r.width),height:Math.round(r.height),top:Math.round(r.top),bottom:Math.round(r.bottom)}};return {title:h.textContent,nav:nav?box(nav):null,headerHeight:nav?Math.round(nav.getBoundingClientRect().bottom-h.getBoundingClientRect().top):null,links:nav?[...nav.querySelectorAll("a")].map(a=>({href:a.getAttribute("href"),text:a.textContent,active:a.getAttribute("aria-current"),...box(a)})):[],bodyOverflow:document.documentElement.scrollWidth>innerWidth,mainOverflow:main.scrollWidth>main.clientWidth,secretMasked:document.body.innerText.includes("••••••••abc"),denied:document.body.innerText.includes("Fixture plan restriction"),connectButtons:[...main.querySelectorAll("button")].filter(b=>b.textContent.trim()==="Connect"&&!b.disabled).length,inspectButtons:main.querySelectorAll('button[aria-label^="Inspect "]').length,bodyText:main.innerText,calls:window.fixtureCalls,overflowNodes:[...main.querySelectorAll("*")].filter(e=>e.getBoundingClientRect().right>main.getBoundingClientRect().right+1).slice(0,8).map(e=>({tag:e.tagName,classes:e.className?.baseVal??e.className,rect:box(e)}))};})()`,
      );
      assert.equal(page.errors.length, 0, page.errors.join(" "));
      assert.equal(page.blockedOrigins.length, 0);
      if (!baseline)
        assert.ok(
          !data.bodyOverflow && !data.mainOverflow,
          JSON.stringify({ path, state, data }),
        );
      if (artifact)
        await writeFile(
          join(artifact, `${path}-${v.width}-${state}.png`),
          await page.screenshot(),
        );
      if (!baseline) {
        await assertSettingsHeading(
          page,
          v,
          {
            connections: "Integrations",
            "mcp-servers": "Custom MCP tools",
            secrets: "API keys",
            plugins: "Plugins",
            skills: "Agent skills",
          }[path],
        );
        assert.equal(
          data.links.length,
          ["skills", "plugins"].includes(path) ? 2 : 3,
        );
        assert.equal(data.links.filter((x) => x.active === "page").length, 1);
        assert.equal(
          data.links.find((x) => x.active === "page").href,
          "/settings/" + path,
        );
        assert.ok(data.links.every((x) => x.height >= 24));
        const counts = Object.fromEntries(
          data.links.map((x) => [x.href, x.text]),
        );
        if (state === "ready") {
          if (["skills", "plugins"].includes(path)) {
            assert.ok(counts["/settings/plugins"].includes("1/1"));
            assert.ok(counts["/settings/skills"].includes("2"));
          } else {
            assert.ok(counts["/settings/connections"].includes("2 linked"));
            assert.ok(counts["/settings/mcp-servers"].includes("1/1"));
            assert.ok(counts["/settings/secrets"].includes("1"));
          }
          if (path === "secrets") assert.ok(data.secretMasked);
        }
        if (state === "empty") {
          if (path === "skills") {
            assert.equal(counts["/settings/plugins"], "Plugins0/0");
            assert.equal(counts["/settings/skills"], "Agent skills0");
          } else {
            assert.equal(
              counts["/settings/connections"],
              "Connected apps0 linked",
            );
            assert.equal(counts["/settings/mcp-servers"], "MCP tools0/0");
            assert.equal(counts["/settings/secrets"], "API keys0");
          }
        }
        if (state === "loading" || state === "error")
          assert.ok(data.links.every((x) => !/[0-9]/.test(x.text)));
        if (state === "partial" && path === "skills")
          assert.ok(!/[0-9]/.test(counts["/settings/skills"]));
        if (state === "denied") {
          assert.ok(data.denied);
          assert.equal(data.connectButtons, 0);
        }
        if (path === "connections") {
          if (state === "loading") {
            assert.ok(data.bodyText.includes("Loading integrations"));
            assert.ok(!data.bodyText.includes("No integrations match"));
          }
          if (state === "error" || state === "invalid") {
            assert.ok(data.bodyText.includes("Integrations unavailable"));
            assert.ok(!data.bodyText.includes("No integrations match"));
          }
          if (state === "empty")
            assert.ok(data.bodyText.includes("No integrations match"));
          if (["loading", "error", "invalid"].includes(state)) {
            assert.equal(data.connectButtons, 0);
            assert.equal(data.inspectButtons, 0);
          }
          if (state === "unconfigured") {
            assert.ok(data.bodyText.includes("Connections unavailable"));
            assert.equal(data.connectButtons, 0);
            assert.equal(data.inspectButtons, 1);
            await page.evaluate(
              `document.querySelector('button[aria-label="Inspect Fixture app tools"]').click()`,
            );
            await page.wait('document.querySelector("[role=dialog]")');
            assert.ok(
              await page.evaluate(
                'Array.from(document.querySelectorAll("[role=dialog] button")).some(b=>b.textContent.includes("Connection unavailable")&&b.disabled)',
              ),
            );
            await page.key("Escape");
            await page.wait('!document.querySelector("[role=dialog]")');
          }
          if (state.startsWith("expired-")) {
            await page.evaluate(
              `document.querySelector('button[aria-label="Inspect Fixture app tools"]').click()`,
            );
            await page.wait('document.querySelector("[role=dialog]")');
            assert.ok(
              await page.evaluate(
                'Array.from(document.querySelectorAll("[role=dialog] button")).some(b=>b.textContent.includes("Reconnect")&&b.disabled)',
              ),
            );
            assert.ok(
              await page.evaluate(
                'Array.from(document.querySelectorAll("[role=dialog] button")).some(b=>b.getAttribute("title")==="Disconnect"&&!b.disabled || b.textContent.trim()==="Disconnect"&&!b.disabled)',
              ),
            );
            await page.key("Escape");
            await page.wait('!document.querySelector("[role=dialog]")');
          }
          if (state === "search-pending") {
            assert.equal(data.connectButtons, 1);
            await page.evaluate(
              `(()=>{const el=document.querySelector('input[aria-label="Search integrations"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'pending');el.dispatchEvent(new Event('input',{bubbles:true}));})()`,
            );
            await page.wait(
              'document.querySelector("main").innerText.includes("Loading integrations")',
            );
            assert.equal(
              await page.evaluate(
                'Array.from(document.querySelectorAll("main button")).filter(b=>b.textContent.trim()==="Connect"&&!b.disabled).length',
              ),
              0,
            );
          }
        }
        assert.ok(!data.calls.some((x) => x.url === "/api/plugins"));
        if (state === "ready" && path === "skills") {
          const actions = await page.evaluate(
            `(()=>{const inspect=[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="SKILL.md"),copy=document.querySelector('main button[aria-label="Copy /fixture-skill"]');if(!inspect||!copy)return null; const dimensions=e=>({width:e.offsetWidth,height:e.offsetHeight,disabled:e.disabled});copy.focus();const focused=document.activeElement===copy;inspect.focus();return {inspect:dimensions(inspect),copy:dimensions(copy),focused};})()`,
          );
          assert.ok(actions && actions.focused);
          assert.ok(
            [actions.inspect, actions.copy].every(
              (x) => x.width >= 24 && x.height >= 24 && !x.disabled,
            ),
          );
          await page.key("Enter");
          await page.wait(
            'document.querySelector("[role=dialog]")?.textContent.includes("Fixture instructions.")',
          );
          await page.key("Escape");
          await page.wait('!document.querySelector("[role=dialog]")');
        }
        // Use the actual keyboard event to navigate to another tab.
        if (state === "ready") {
          const target = data.links.find((x) => x.active !== "page").href;
          await page.evaluate(
            `document.querySelector('main nav a[href="${target}"]').focus()`,
          );
          await page.key("Enter");
          await page.wait(`window.fixtureNavigation?.includes("${target}")`);
          await page.wait(
            `document.querySelector('main nav a[href="${target}"][aria-current="page"]')`,
          );
        }
      }
      assert.ok(
        (await page.evaluate("window.fixtureCalls")).every(
          (x) => x.method === "GET",
        ),
      );
      report.push({ width: v.width, path, state, ...data });
      console.log(
        JSON.stringify({
          width: v.width,
          path,
          state,
          headerHeight: data.headerHeight,
          nav: data.nav,
          links: data.links,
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
