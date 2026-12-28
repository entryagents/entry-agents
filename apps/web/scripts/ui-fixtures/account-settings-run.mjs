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
const routes = ["profile", "preferences", "models", "usage"];
const mime = {
  "index.html": "text/html",
  "global.css": "text/css",
  "account-settings-fixture.js": "text/javascript",
};
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "account-settings-build.mjs"), work],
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
      ["skills-error", "skills-malformed", "ready"].map((state) => ({
        v,
        path: "skills",
        state,
      })),
    ),
    ...viewports.flatMap((v) =>
      routes.map((path) => ({ v, path, state: "ready" })),
    ),
    ...["loading", "error", "empty"].flatMap((state) =>
      routes.map((path) => ({ v: viewports[0], path, state })),
    ),
    { v: viewports[0], path: "models", state: "save-error" },
    { v: viewports[0], path: "models", state: "stale-draft" },
    { v: viewports[0], path: "preferences", state: "stale-draft" },
    ...viewports.slice(1).flatMap((v) =>
      ["loading", "error", "empty"].map((state) => ({
        v,
        path: "profile",
        state,
      })),
    ),
    ...viewports.map((v) => ({ v, path: "profile", state: "stale-usage" })),
  ];
  for (const { v, path, state } of process.argv.includes("--skills-only")
    ? scenarios.filter((x) => x.path === "skills")
    : process.argv.includes("--stale-only")
      ? scenarios.filter((x) => x.state === "stale-draft")
      : process.argv.includes("--profile-only")
        ? scenarios.filter((x) => x.path === "profile")
        : process.argv.includes("--models-only")
          ? scenarios.filter((x) => x.path === "models")
          : scenarios) {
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
      if (path === "profile" && state === "stale-usage") {
        await page.wait(
          'document.querySelector("main").innerText.includes("123")',
        );
        await page.evaluate(
          'window.fixtureRevalidate("error",undefined,"/api/usage")',
        );
      }
      const data = await page.evaluate(
        `(()=>{const main=document.querySelector("main"),slider=main.querySelector('input[type=range]');return {text:main.innerText,bodyOverflow:document.documentElement.scrollWidth>innerWidth,mainOverflow:main.scrollWidth>main.clientWidth,slider:slider?{value:slider.value,disabled:slider.disabled,height:slider.offsetHeight}:null,enabledSwitches:[...main.querySelectorAll('[role=switch]')].filter(x=>!x.disabled).length,enabledComboboxes:[...main.querySelectorAll('[role=combobox]')].filter(x=>!x.disabled).length,calls:window.fixtureCalls,overflowNodes:[...main.querySelectorAll("*")].filter(e=>e.getBoundingClientRect().right>main.getBoundingClientRect().right+1).slice(0,8).map(e=>({tag:e.tagName,classes:e.className?.baseVal??e.className,width:e.offsetWidth}))};})()`,
      );
      assert.equal(page.errors.length, 0, page.errors.join(" "));
      assert.equal(page.blockedOrigins.length, 0);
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
            profile: "Profile",
            preferences: "Preferences",
            models: "Models",
            usage: "Usage",
            skills: "Agent skills",
          }[path],
        );
        if (path === "skills") {
          await page.evaluate(
            '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("GitHub skill packs")).click()',
          );
          await page.wait('document.querySelector("main #skill-repo-source")');
          const blocked = await page.evaluate(
            '[...document.querySelectorAll("main button")].find(b=>b.textContent.includes("Add skill")).disabled',
          );
          assert.equal(
            blocked,
            state !== "ready",
            "Unknown saved skill list must never enable replacement PATCH",
          );
          if (state !== "ready") {
            await page.evaluate(
              'window.fixtureRecover();[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Retry installed skills").click()',
            );
            await page.wait(
              '!([...document.querySelectorAll("main button")].find(b=>b.textContent.includes("Add skill")).disabled)',
            );
          }
          await page.evaluate(
            '[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Install").click()',
          );
          await page.wait('window.fixtureCalls.some(x=>x.method==="PATCH")');
          const patches = await page.evaluate(
            'window.fixtureCalls.filter(x=>x.method==="PATCH")',
          );
          assert.deepEqual(
            patches.map((x) => x.body),
            [
              {
                globalSkillRefs: [
                  { source: "fixture/original", skillName: "existing" },
                  { source: "fixture/new", skillName: "new" },
                ],
              },
            ],
          );
          assert.equal(
            await page.evaluate(
              "document.documentElement.scrollWidth>innerWidth",
            ),
            false,
          );
        }
        if (path === "profile") {
          if (state === "ready" || state === "stale-usage")
            assert.ok(/Total prompts\s+123/.test(data.text));
          if (state === "empty") assert.ok(/Total prompts\s+0/.test(data.text));
          if (state === "loading")
            assert.ok(
              !/Total prompts\s+0/.test(data.text) &&
                !data.text.includes("unavailable"),
            );
          if (state === "error") {
            assert.ok(
              /Total prompts\s+—/.test(data.text),
              "unknown usage must not be zero",
            );
            assert.ok(data.text.includes("Usage data is unavailable"));
            assert.ok(!data.text.includes("Less\nMore"));
          }
          if (state === "stale-usage") {
            assert.ok(data.text.includes("Showing previously loaded usage"));
            assert.ok(data.text.includes("Less\nMore"));
          }
          if (state === "error" || state === "stale-usage") {
            await page.evaluate(
              `window.fixtureRecover();[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Retry").focus()`,
            );
            await page.key("Enter");
            await page.wait(
              '/Total prompts\\s+123/.test(document.querySelector("main").innerText)&&!document.querySelector("main").innerText.includes("unavailable")&&!document.querySelector("main").innerText.includes("Showing previously loaded usage")',
            );
            assert.ok(
              (await page.evaluate("window.fixtureCalls")).every(
                (x) => x.method === "GET",
              ),
            );
          }
        }
        if (path === "models") {
          assert.equal(
            await page.evaluate(
              'Boolean(document.querySelector("#preferred-image-model"))',
            ),
            false,
            "Hard-off runtime adds no image setting",
          );
          assert.equal(
            data.calls.some((x) => x.url === "/api/settings/image-models"),
            false,
            "Hard-off settings never request the image catalog",
          );
        }
        if (path === "models" && state === "ready") {
          assert.equal(data.slider.value, "73");
          assert.ok(
            data.text.includes(
              "Inspect skill instructions and install GitHub skill packs.",
            ),
          );
        }
        if (path === "preferences" && state === "ready") {
          assert.ok(data.text.includes("Default diff view"));
          assert.ok(
            !data.text.includes(
              "How file changes are displayed in the workspace",
            ),
          );
        }
        if (path === "usage" && state === "ready") {
          assert.ok(data.text.includes("Usage"));
          assert.ok(
            !data.text.includes(
              "Token volume, cache efficiency, models, and repository activity",
            ),
          );
        }
        if (
          state === "error" &&
          (path === "models" || path === "preferences")
        ) {
          assert.equal(data.enabledSwitches, 0);
          assert.equal(data.enabledComboboxes, 0);
          assert.ok(!data.slider || data.slider.disabled);
          assert.ok(/couldn.t load|unavailable/i.test(data.text));
        }
        if (state === "loading" && path === "models")
          assert.ok(!data.slider || data.slider.disabled);
      }
      assert.ok(data.calls.every((x) => x.method === "GET"));
      if (!baseline) {
        // Every actual rendered route and state must reflow.
        assert.ok(
          !data.bodyOverflow && !data.mainOverflow,
          JSON.stringify({ path, state, nodes: data.overflowNodes }),
        );
        if (
          state === "error" &&
          (path === "models" || path === "preferences")
        ) {
          await page.evaluate(
            `window.fixtureRecover();[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Retry").focus()`,
          );
          await page.key("Enter");
          await page.wait(
            path === "models"
              ? 'document.querySelector("main input[type=range]")?.value==="73"'
              : 'document.querySelectorAll("main [role=switch]").length===7',
          );
          assert.ok(
            (await page.evaluate("window.fixtureCalls")).every(
              (x) => x.method === "GET",
            ),
          );
        }
        if (state === "stale-draft") {
          const patches = () =>
            page.evaluate('window.fixtureCalls.filter(x=>x.method==="PATCH")');
          if (path === "models") {
            await page.evaluate(
              'document.querySelector("main input[type=range]").focus()',
            );
            await page.key("ArrowDown");
            await page.wait(
              'document.querySelector("main input[type=range]").value==="72"',
            );
            // Actual model popover can escape an inert wrapper; it must unmount.
            await page.evaluate(
              '[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Fixture model").focus()',
            );
            await page.key("Enter");
            await page.wait(
              'Boolean(document.querySelector("[data-radix-popper-content-wrapper]"))',
            );
          }
          await page.evaluate('window.fixtureRevalidate("error")');
          await page.wait(
            'document.querySelector("main [role=alert]")?.textContent.includes("unavailable")',
          );
          // While stale, no visible/focusable edit controls are permitted.
          const blocked = await page.evaluate(
            `(()=>{const main=document.querySelector("main");return [...main.querySelectorAll('input,button,[role=switch]')].filter(e=>!e.disabled&&e.getClientRects().length&&(e.matches("input,[role=switch],[role=combobox]")||(e.textContent.trim()!=="Retry"&&e.textContent.trim()!==""))).map(e=>e.textContent.trim())})()`,
          );
          assert.deepEqual(blocked, []);
          assert.equal((await patches()).length, 0);
          if (path === "models") {
            await page.wait(
              '!document.querySelector("[data-radix-popper-content-wrapper]")',
            );
            assert.ok(
              await page.evaluate(
                'Boolean(document.querySelector("[data-preferences-content][hidden][inert]"))',
              ),
            );
          }
          if (artifact)
            await writeFile(
              join(artifact, `${path}-320-stale-blocked.png`),
              await page.screenshot(),
            );
          await page.evaluate(
            `window.fixtureRecover();[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Retry").focus()`,
          );
          await page.key("Enter");
          if (path === "models") {
            await page.wait(
              'document.querySelector("main input[type=range]")?.getClientRects().length>0',
            );
            assert.equal(
              await page.evaluate(
                'document.querySelector("main input[type=range]").value',
              ),
              "72",
              "unsaved draft survives failed revalidation",
            );
            assert.equal((await patches()).length, 0);
            await page.evaluate(
              '[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Save").focus()',
            );
            await page.key("Enter");
            await page.wait(
              '[...document.querySelectorAll("main [role=status]")].some(e=>e.textContent.trim()==="Saved")',
            );
            assert.deepEqual(await patches(), [
              {
                url: "/api/settings/preferences",
                method: "PATCH",
                body: { compactionThreshold: 72 },
              },
            ]);
            await page.evaluate('window.fixtureRevalidate("ready",84)');
            await page.wait(
              'document.querySelector("main input[type=range]").value==="84"',
            );
            assert.equal(
              await page.evaluate(
                '[...document.querySelectorAll("main [role=status]")].some(e=>e.textContent.trim()==="Saved")',
              ),
              false,
              "different authoritative value cannot carry prior Saved label",
            );
            assert.equal((await patches()).length, 1);
          } else {
            await page.wait(
              '[...document.querySelectorAll("main [role=switch]")].filter(e=>e.getClientRects().length&&!e.disabled).length===7',
            );
            assert.equal((await patches()).length, 0);
          }
        }
        if (path === "models" && state === "save-error") {
          const patchCalls = () =>
            page.evaluate('window.fixtureCalls.filter(x=>x.method==="PATCH")');
          const clickButton = async (label) => {
            await page.evaluate(
              `([...document.querySelectorAll("main button")].find(b=>b.textContent.trim()===${JSON.stringify(label)})).focus()`,
            );
            await page.key("Enter");
          };
          assert.equal(data.slider.value, "73");
          assert.ok(data.slider.height >= 24);
          await page.evaluate(
            'document.querySelector("main input[type=range]").focus()',
          );
          await page.key("ArrowDown");
          await page.wait(
            'document.querySelector("main input[type=range]").value==="72"',
          );
          assert.equal((await patchCalls()).length, 0);
          await clickButton("Reset to 95%");
          await page.wait(
            'document.querySelector("main input[type=range]").value==="95"',
          );
          assert.equal((await patchCalls()).length, 0);
          await clickButton("Save");
          await page.wait(
            'document.querySelector("main input[type=range]").disabled',
          );
          await page.key("Enter");
          await page.wait(
            'document.querySelector("main [role=alert]")?.textContent.includes("not confirmed")',
          );
          assert.deepEqual(await patchCalls(), [
            {
              url: "/api/settings/preferences",
              method: "PATCH",
              body: { compactionThreshold: 95 },
            },
          ]);
          assert.equal(
            await page.evaluate(
              'document.querySelector("main input[type=range]").value',
            ),
            "95",
          );
          await page.evaluate("window.fixtureRecover()");
          await clickButton("Retry save");
          await page.wait(
            '[...document.querySelectorAll("main [role=status]")].some(e=>e.textContent.trim()==="Saved")',
          );
          assert.deepEqual(await patchCalls(), [
            {
              url: "/api/settings/preferences",
              method: "PATCH",
              body: { compactionThreshold: 95 },
            },
            {
              url: "/api/settings/preferences",
              method: "PATCH",
              body: { compactionThreshold: 95 },
            },
          ]);
          if (artifact)
            await writeFile(
              join(artifact, "models-320-confirmed.png"),
              await page.screenshot(),
            );
          await page.navigate("/index.html?" + query);
          await page.wait(
            'document.querySelector("main input[type=range]")?.value==="95"',
          );
          assert.ok(
            (await page.evaluate("window.fixtureCalls")).some(
              (x) =>
                x.url === "/api/settings/preferences" && x.method === "GET",
            ),
          );
          assert.equal((await patchCalls()).length, 0);
        }
      }
      report.push({ width: v.width, path, state, ...data });
      console.log(
        JSON.stringify({
          width: v.width,
          path,
          state,
          slider: data.slider,
          enabledSwitches: data.enabledSwitches,
          enabledComboboxes: data.enabledComboboxes,
          overflow: data.bodyOverflow || data.mainOverflow,
          text: data.text.slice(0, 300),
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
