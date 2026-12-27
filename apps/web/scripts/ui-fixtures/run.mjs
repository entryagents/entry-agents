// Opt-in deterministic browser contracts; no browser/driver dependency.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPage, launchChrome } from "./chromium.mjs";

const webRoot = resolve(import.meta.dirname, "../..");
const outputArg = process.argv.find((arg) => arg.startsWith("--output="));
const mutateSpacing = process.argv.includes("--mutate=spacing");
const match = process.argv
  .find((arg) => arg.startsWith("--match="))
  ?.slice("--match=".length);
const output = outputArg ? resolve(outputArg.slice("--output=".length)) : null;
if (output) await mkdir(output, { recursive: true });
const work = await mkdtemp(join(tmpdir(), "entry-ui-contract-"));
const report = [];
let server;
let browser;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const equal = (actual, expected, message) =>
  assert.deepEqual(actual, expected, message);
const between = (value, min, max, message) =>
  assert.ok(
    value >= min && value <= max,
    `${message}: ${value} not in ${min}–${max}px`,
  );
const historicalPaths = [
  "apps/web/app/really-long-workspace-directory/another-nested-long-package/component-with-a-very-long-file-name.tsx",
  "src/components/render/another-feature.ts",
  "src/old/deleted-file.ts",
  "src/notes/setup.md",
];
const livePath = "src/current/live-only.ts";
const viewports = [
  {
    name: "mobile320",
    width: 320,
    height: 720,
    mobile: true,
    panelWidth: "100%",
  },
  {
    name: "mobile375",
    width: 375,
    height: 812,
    mobile: true,
    panelWidth: "100%",
  },
  {
    name: "split390",
    width: 1440,
    height: 900,
    mobile: false,
    panelWidth: "390px",
  },
];

async function startServer() {
  const mime = {
    "index.html": "text/html",
    "global.css": "text/css",
    "fixture.css": "text/css",
    "fixture.js": "text/javascript",
  };
  server = createServer(async (req, res) => {
    // A whitelist: never serve source files, environment files, or any API.
    const path =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!Object.hasOwn(mime, path) || req.method !== "GET") {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(join(work, path));
      res.writeHead(200, {
        "Content-Type": mime[path],
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

async function runCase(origin, surface, viewport, theme, state, check) {
  const name = `${surface}-${viewport.name}-${theme}-${state}`;
  if (match && !name.includes(match)) return;
  const page = await createPage(browser, origin, viewport);
  let error;
  try {
    const query = new URLSearchParams({
      surface,
      state,
      theme,
      width: viewport.panelWidth,
    });
    await page.navigate(`/index.html?${query}`);
    if (mutateSpacing) {
      await page.evaluate(
        `(() => {const style=document.createElement("style"); style.textContent=".sable-cmp-card .composer-controls{padding-bottom:32px!important}.sable-rail .version-select-bar{padding-block:24px!important}"; document.head.append(style);})()`,
      );
    }
    const metrics = await check(page, viewport, theme, state, name);
    equal(page.errors, [], "Browser exceptions");
    equal(
      page.blockedOrigins,
      [],
      "Unexpected external browser requests were blocked",
    );
    report.push({ name, passed: true, metrics });
    console.log(`PASS ${name}`);
  } catch (caught) {
    error = caught;
    report.push({
      name,
      passed: false,
      error: String(caught),
      browserErrors: page.errors,
    });
    console.error(`FAIL ${name}: ${caught.message}`);
  } finally {
    if (output && error)
      await writeFile(
        join(output, `${name}-failure.png`),
        await page.screenshot().catch(() => Buffer.alloc(0)),
      );
    await page.close();
  }
}

async function capture(page, name) {
  if (output)
    await writeFile(join(output, `${name}.png`), await page.screenshot());
}
async function focus(page, selector) {
  await page.evaluate(
    `document.querySelector(${JSON.stringify(selector)}).focus()`,
  );
  await page.wait(
    `document.activeElement.matches(${JSON.stringify(selector)})`,
  );
}
async function press(page, key) {
  await page.key(key);
  // Radix selection/focus occurs after its open/close effect. Predicate waits
  // below verify the result; this permits the lifecycle animation to finish.
  await delay(175);
}
async function composerCheck(page, viewport, theme, state, name) {
  await page.wait(
    "document.querySelector('.composer-controls') && document.querySelector('.sable-cmp-card textarea')",
  );
  if (state !== "gate" && state !== "awaiting" && !viewport.mobile)
    await page.wait("document.querySelector('[data-composer-context]')");
  await delay(100);
  const metrics = await page.evaluate(`(() => {
    const card=document.querySelector('.sable-cmp-card'), toolbar=card.querySelector('.composer-controls'), bounds=card.getBoundingClientRect();
    const buttons=[...toolbar.querySelectorAll('button')].map(b=>{const r=b.getBoundingClientRect();return {label:b.getAttribute('aria-label'),width:r.width,height:r.height,top:r.top,left:r.left,right:r.right,bottom:r.bottom}});
    const badges=[...toolbar.querySelectorAll('.composer-action-controls span[aria-hidden="true"]')].map(x=>{const r=x.getBoundingClientRect();return r.left>=bounds.left&&r.right<=bounds.right&&r.top>=bounds.top&&r.bottom<=bounds.bottom});
    return {height:bounds.height,toolbar:toolbar.getBoundingClientRect().height,buttons,badges,overflow:document.documentElement.scrollWidth>innerWidth,inside:buttons.every(b=>b.left>=bounds.left&&b.right<=bounds.right&&b.top>=bounds.top&&b.bottom<=bounds.bottom),draft:card.querySelector('textarea').value,inert:card.querySelector('form').inert,theme:document.documentElement.classList.contains('dark')?'dark':'light'};
  })()`);
  equal(metrics.theme, theme, "Theme");
  equal(metrics.overflow, false, "Horizontal page overflow");
  equal(metrics.inside, true, "Controls must remain inside the composer");
  assert.ok(metrics.badges.every(Boolean), "Queue/inbox badges remain visible");
  between(metrics.toolbar, 38, 44, "One compact toolbar");
  if (state === "gate") {
    equal(metrics.inert, true, "Gate prevents interactions");
    equal(metrics.draft, "A draft must remain legible", "Gate keeps draft");
    assert.ok(metrics.height > 90, "Status has separate space");
    assert.ok(
      await page.evaluate(
        "!document.querySelector('.sable-cmp-card form').className.includes('blur')",
      ),
    );
  } else {
    between(metrics.height, 84, 90, "One-line composer");
    equal(metrics.inert, false, "Ungated form");
    assert.ok(
      metrics.buttons.every((b) => b.width >= 24 && b.height >= 24),
      "Minimum 24px effective targets",
    );
    assert.ok(
      metrics.buttons.some(
        (b) =>
          b.label?.includes("A very long model name") &&
          b.label.includes("High reasoning"),
      ),
      "Truncated model has exact accessible name",
    );
    equal(
      metrics.buttons.some((b) => b.label === "Context 95% used, near limit"),
      !viewport.mobile && state !== "awaiting",
      "Desktop keeps direct context access; mobile uses selector without duplicate ring",
    );
    assert.ok(
      metrics.buttons.some((b) => b.label === "Attach files"),
      "Attachment target retained",
    );
    const action =
      state === "busy" || state === "pending"
        ? "Queue message"
        : state === "stop"
          ? "Stop response"
          : "Send message";
    assert.ok(
      metrics.buttons.some((b) => b.label === action),
      `Missing ${action}`,
    );
    if (state === "busy")
      assert.ok(metrics.buttons.some((b) => b.label === "Send to agent inbox"));
  }
  await capture(page, name);
  if (state !== "gate" && state !== "stop") {
    await focus(page, '[aria-label="Attach files"]');
    await press(page, "Tab");
    await page.wait(
      "document.activeElement.hasAttribute('data-composer-model')",
    );
    if (!viewport.mobile && state !== "awaiting") {
      await press(page, "Tab");
      await page.wait(
        "document.activeElement.hasAttribute('data-composer-context')",
      );
      await press(page, "Enter");
      await page.wait("window.fixtureCalls.some(([kind])=>kind==='context')");
      await focus(page, "[data-composer-model]");
    }
    await press(page, "Enter");
    const panel = viewport.mobile
      ? "[data-slot=drawer-content]"
      : "[data-slot=popover-content]";
    const row = panel + ' button[aria-label^="Context"]';
    await page.wait(`document.querySelector(${JSON.stringify(row)})`);
    const rowLabel = await page.evaluate(
      `document.querySelector(${JSON.stringify(row)}).getAttribute('aria-label')`,
    );
    if (state === "awaiting") equal(rowLabel, "Context, awaiting usage");
    else
      assert.ok(
        rowLabel.includes("95% used, near limit") &&
          rowLabel.includes("95") &&
          rowLabel.includes("100"),
        "Selector context row reports used/max and percentage",
      );
    await capture(page, name + "-model-selector");
    await focus(page, row);
    await press(page, "Enter");
    await page.wait(
      "document.querySelector('[aria-label=\"Back to model selection\"]')",
    );
    await page.wait(
      "document.activeElement.getAttribute('aria-label')==='Back to model selection'",
    );
    const detailText = await page.evaluate(
      `document.querySelector(${JSON.stringify(panel)}).textContent`,
    );
    if (state === "awaiting") {
      assert.ok(
        detailText.includes("Awaiting context usage") &&
          detailText.includes("No recorded token usage yet") &&
          !detailText.includes("0%"),
        "Absent context evidence remains unavailable",
      );
    } else {
      for (const expected of [
        "95%",
        "Free space",
        "Autocompact buffer",
        "Total input",
        "Cache read",
        "Cache write",
        "Output",
        "Reasoning",
        "Cache hit",
        "Compactions",
        "Cost",
      ]) {
        assert.ok(
          detailText.includes(expected),
          `Missing context detail ${expected}`,
        );
      }
      if (state === "unknown-cache")
        assert.ok(
          await page.evaluate(
            "!!document.querySelector('[title=\"Cache-write details unavailable\"]')",
          ),
        );
      else
        assert.ok(
          await page.evaluate(
            "!!document.querySelector('[title=\"2,000 provider-reported prompt cache-write tokens\"]')",
          ),
          "Reported cache write retained",
        );
    }
    const compactDisabled = await page.evaluate(
      `[...document.querySelectorAll(${JSON.stringify(panel + " button")})].find(b=>b.textContent.includes('Compact conversation')||b.textContent.includes('Compacting')).disabled`,
    );
    equal(
      compactDisabled,
      ["busy", "pending", "compacting", "awaiting"].includes(state),
      "Context compaction admission",
    );
    await capture(page, name + "-context");
    await press(page, "Enter"); // focused Back
    await page.wait(`document.activeElement.matches(${JSON.stringify(row)})`);
    await press(page, "Enter");
    await page.wait(
      "document.querySelector('[aria-label=\"Back to model selection\"]')",
    );
    if (state === "idle" || state === "unknown-cache") {
      await page.evaluate(
        `[...document.querySelectorAll(${JSON.stringify(panel + " button")})].find(b=>b.textContent.includes('Compact conversation')).click()`,
      );
      await page.wait("window.fixtureCalls.some(([kind])=>kind==='compact')");
    } else {
      await press(page, "Escape");
      equal(
        await page.evaluate(
          "window.fixtureCalls.some(([kind])=>kind==='compact')",
        ),
        false,
      );
    }
    await page.wait(`!document.querySelector(${JSON.stringify(panel)})`);
    await page.wait(
      viewport.mobile
        ? "document.activeElement.hasAttribute('data-composer-model')"
        : "document.activeElement.tagName==='TEXTAREA'",
    );
  }
  if (state === "busy") {
    await focus(page, "[data-composer-permission]");
    await press(page, "Enter");
    await page.wait(
      "document.querySelector('[data-slot=popover-content]')?.textContent.includes('Full access')",
    );
    await press(page, "Escape");
    await page.wait(
      "document.activeElement.hasAttribute('data-composer-permission')",
    );
    await page.evaluate(
      "document.querySelector('[aria-label=\"Queue message\"]').click()",
    );
    await page.wait("window.fixtureCalls.some(([kind])=>kind==='queue')");
  } else if (state === "stop") {
    await page.evaluate(
      "document.querySelector('[aria-label=\"Stop response\"]').click()",
    );
    await page.wait("window.fixtureCalls.some(([kind])=>kind==='stop')");
  }
  return metrics;
}

async function workspaceCheck(page, viewport, theme, state, name) {
  await page.wait(
    "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Review')",
  );
  await page.evaluate(
    "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Review').click()",
  );
  await page.wait("document.querySelector('.sable-rail .ch-item')");
  const expected =
    state === "commit"
      ? "Commit + edits"
      : state === "loading"
        ? "Loading commit"
        : "Recorded edits · no full diff";
  await page.wait(
    `document.querySelector('[data-history-details]')?.textContent.trim()===${JSON.stringify(expected)}`,
  );
  const metrics = await page.evaluate(`(() => {
    const rail=document.querySelector('.sable-rail'), row=rail.querySelector('.ch-row'), bounds=rail.getBoundingClientRect();
    const picker=rail.querySelector('[role=combobox]'), info=rail.querySelector('[data-history-details]');
    const p=picker.getBoundingClientRect(), i=info.getBoundingClientRect();
    const items=[...rail.querySelectorAll('.ch-item')];
    return {firstFileTop:row.getBoundingClientRect().top-bounds.top,firstFileHeight:items[0].offsetHeight,barHeight:rail.querySelector('.version-select-bar').offsetHeight,triggerHeight:p.height,infoHeight:i.height,fit:p.right<=i.left&&i.right<=bounds.right,overflow:rail.scrollWidth>rail.clientWidth,selected:rail.dataset.fixtureSelected,paths:items.map(x=>x.dataset.diffFilePath),labels:items.map(x=>x.querySelector('.ch-row').getAttribute('aria-label')),deletedOpen:!!items.find(x=>x.dataset.diffFilePath.includes('deleted-file')).querySelector('[aria-label^="Open"]'),theme:document.documentElement.classList.contains('dark')?'dark':'light'};
  })()`);
  equal(metrics.theme, theme, "Theme");
  equal(metrics.selected, "1", "File Summary Review selects exact turn");
  equal(
    metrics.paths,
    historicalPaths,
    "Never substitute current working-tree paths",
  );
  equal(metrics.deletedOpen, false, "Deleted file cannot open as current");
  equal(metrics.fit, true, "Version and provenance controls don't overlap");
  equal(metrics.overflow, false, "Workspace doesn't overflow");
  between(metrics.firstFileTop, 70, 95, "Compact history begins near 82px");
  between(metrics.triggerHeight, 24, 32, "Version target");
  between(metrics.infoHeight, 24, 38, "Info target");
  between(
    metrics.barHeight,
    30,
    42,
    "Version and provenance share one compact bar",
  );
  assert.ok(
    metrics.labels[0].includes(historicalPaths[0]),
    "Full long file path is accessible",
  );
  assert.ok(
    metrics.labels.every(
      (label) => label.includes("history") || label.includes("no exact diff"),
    ),
  );
  await capture(page, name);

  await focus(page, "[data-history-details]");
  await press(page, "Enter");
  await page.wait("document.querySelector('[data-slot=popover-content]')");
  const details = await page.evaluate(
    "document.querySelector('[data-slot=popover-content]').textContent",
  );
  assert.ok(
    details.includes(
      state === "loading" ? "GitHub commit data loads" : "live working tree",
    ),
    "Historical provenance stays truthful",
  );
  await press(page, "Escape");
  await page.wait(
    "document.activeElement.hasAttribute('data-history-details')",
  );
  await page.evaluate(
    "document.querySelector('[aria-label^=\"Open current workspace file\"]').click()",
  );
  await page.wait("window.fixtureCalls.some(([kind])=>kind==='open')");
  equal(
    await page.evaluate("window.fixtureCalls.find(([kind])=>kind==='open')[1]"),
    historicalPaths[0],
    "Open exact current path",
  );
  await focus(page, '[role="combobox"]');
  await press(page, "Enter");
  await page.wait("document.querySelector('[role=option]')");
  const sizes = await page.evaluate(
    "[...document.querySelectorAll('[role=option]')].map(x=>x.offsetHeight)",
  );
  assert.ok(
    sizes.every((size) => size >= 24 && size <= 36),
    "Compact keyboard picker targets",
  );
  await press(page, "Home");
  await press(page, "Enter");
  await page.wait(
    "!document.querySelector('.sable-rail').dataset.fixtureSelected && document.querySelector('.ch-item')?.dataset.diffFilePath==='src/current/live-only.ts'",
  );
  await page.wait("document.activeElement.getAttribute('role')==='combobox'");
  equal(
    await page.evaluate(
      "[...document.querySelectorAll('.ch-item')].map(x=>x.dataset.diffFilePath)",
    ),
    [livePath],
    "All changes uses live state",
  );
  equal(
    await page.evaluate("!!document.querySelector('[data-history-details]')"),
    false,
    "Live state has no historical notice",
  );
  await press(page, "Enter");
  await page.wait("document.querySelector('[role=option]')");
  await press(page, "Home");
  await press(page, "ArrowDown");
  await press(page, "Enter");
  await page.wait(
    "document.querySelector('.sable-rail').dataset.fixtureSelected==='2'",
  );
  await page.wait("document.activeElement.getAttribute('role')==='combobox'");
  equal(
    await page.evaluate(
      "[...document.querySelectorAll('.ch-item')].map(x=>x.dataset.diffFilePath)",
    ),
    [livePath],
    "Version 2 reselects only its paths",
  );
  return metrics;
}

async function extremeCheck(page, _viewport, _theme, _state, name) {
  await page.wait("document.querySelector('.version-select-trigger')");
  const metrics = await page.evaluate(`(() => {
    const row=document.querySelector('.version-select-bar'), picker=row.querySelector('[role=combobox]'), value=picker.querySelector('[data-slot=select-value]');
    return {label:picker.getAttribute('aria-label'),overflow:row.scrollWidth>row.clientWidth,fit:value.scrollWidth<=value.clientWidth,height:row.offsetHeight};
  })()`);
  equal(metrics.label, "Select changes version: Version 1234, 1000 files");
  equal(metrics.overflow, false);
  equal(metrics.fit, true, "Large count/label stays inside trigger");
  between(metrics.height, 30, 42, "Large version wraps only if necessary");
  await capture(page, name);
  return metrics;
}

try {
  const built = spawnSync(
    process.env.BUN ?? "bun",
    [join(import.meta.dirname, "build.mjs"), work],
    {
      cwd: webRoot,
      stdio: "inherit",
      // Do not inherit application credentials or deployment config.
      env: Object.fromEntries(
        Object.entries(process.env)
          .filter(([key]) =>
            [
              "PATH",
              "HOME",
              "USERPROFILE",
              "SYSTEMROOT",
              "TMPDIR",
              "TMP",
              "TEMP",
              "LD_LIBRARY_PATH",
            ].includes(key),
          )
          .concat([["NODE_ENV", "production"]]),
      ),
    },
  );
  if (built.error) throw built.error;
  assert.equal(built.status, 0, "Fixture build failed");
  const origin = await startServer();
  browser = await launchChrome(join(work, "chrome-profile"));
  for (const viewport of viewports)
    for (const theme of ["light", "dark"]) {
      for (const state of ["idle", "busy", "stop", "gate"]) {
        await runCase(
          origin,
          "composer",
          viewport,
          theme,
          state,
          composerCheck,
        );
      }
    }
  for (const state of ["pending", "compacting", "awaiting", "unknown-cache"]) {
    await runCase(
      origin,
      "composer",
      viewports[0],
      "light",
      state,
      composerCheck,
    );
    await runCase(
      origin,
      "composer",
      viewports[2],
      "dark",
      state,
      composerCheck,
    );
  }
  for (const viewport of viewports)
    for (const theme of ["light", "dark"]) {
      for (const state of ["recorded", "commit", "loading"]) {
        await runCase(
          origin,
          "workspace",
          viewport,
          theme,
          state,
          workspaceCheck,
        );
      }
    }
  await runCase(
    origin,
    "extreme",
    viewports[0],
    "light",
    "recorded",
    extremeCheck,
  );
  const passed = report.filter((item) => item.passed).length;
  console.log(
    `UI fixture contracts: ${passed}/${report.length} passed${mutateSpacing ? " (spacing mutation injected)" : ""}`,
  );
  if (passed !== report.length || report.length === 0) process.exitCode = 1;
} finally {
  if (output)
    await writeFile(
      join(output, "report.json"),
      JSON.stringify(report, null, 2),
    );
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(work, { recursive: true, force: true });
}
