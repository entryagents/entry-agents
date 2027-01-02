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
const newSaveBaseline = process.argv.includes("--new-save-baseline");
const offlineComposerBaseline = process.argv.includes(
  "--offline-composer-baseline",
);
const workspaceCompactBaseline = process.argv.includes(
  "--workspace-compact-baseline",
);
const managedParityBaseline = process.argv.includes(
  "--managed-parity-baseline",
);
const reviewDraftBaseline = process.argv.includes("--review-draft-baseline");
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
    // Serve only the two existing public cloud images used by landing/login,
    // including Next's optimizer URL (fixture returns original image bytes).
    const url = new URL(req.url, "http://localhost");
    const imagePath =
      path === "_next/image" ? url.searchParams.get("url") : "/" + path;
    if (
      req.method === "GET" &&
      ["/images/hero-cloud-dark.jpg", "/images/hero-cloud-light.jpg"].includes(
        imagePath,
      )
    ) {
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "no-store",
      });
      res.end(await readFile(join(webRoot, "public", imagePath)));
      return;
    }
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
  const syntheticImages =
    state === "web-search-image-mode"
      ? {
          "https://images.example.com/a.png":
            "iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAAERklEQVR4nO3TAQmAAADEQJsYwiBmMYGVjGiKZzAGF2E7zvuN2PdcETvwwjKFF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZeoH4MWfVA6jPSkAAAAASUVORK5CYII=",
          "https://images.example.com/b.png":
            "iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAAERklEQVR4nO3TAQmAAADEQJsYwiBmMYGVjGiKZzAGF2E7zvuN2PdcETvwwjKFF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZaqB5fDCMtXAcnhhmWpgObywTDWwHF5YphpYDi8sUw0shxeWqQaWwwvLVAPL4YVlqoHl8MIy1cByeGGZamA5vLBMNbAcXlimGlgOLyxTDSyHF5apBpbDC8tUA8vhhWWqgeXwwjLVwHJ4YZlqYDm8sEw1sBxeWKYaWA4vLFMNLIcXlqkGlsMLy1QDy+GFZeoH4MWfVA6jPSkAAAAASUVORK5CYII=",
          "https://images.example.com/c.png": null,
        }
      : {};
  const page = await createPage(browser, origin, viewport, syntheticImages);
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
const readingLayoutBaselines = new Map();
async function readingLayoutCheck(page, viewport, theme, state, name) {
  await page.wait(
    "document.querySelector('.sable-cmp-card') && document.querySelector('[data-find-msg-id=assistant2] .sable-md')",
  );
  await page.evaluate(
    `(()=>{const style=document.createElement('style');style.textContent='#fixture-scroll::-webkit-scrollbar{width:14px} #fixture-scroll::-webkit-scrollbar-thumb{background:#777}';document.head.append(style);const s=document.querySelector('#fixture-scroll');s.scrollTop=s.scrollHeight;})()`,
  );
  await delay(175);
  const metrics = await page.evaluate(
    `(()=>{const s=document.querySelector('#fixture-scroll'),c=document.querySelector('.sable-cmp-card'),a=document.querySelector('[data-find-msg-id=assistant2] .sable-md'),u=document.querySelector('[data-find-msg-id=user2] .sable-user-card'),f=document.querySelector('[data-find-msg-id=assistant2] .entry-chat-response-footer'),r=e=>e.getBoundingClientRect();return {feed:r(a).width,composer:r(c).width,delta:r(a).x-r(c).x,gap:r(a).y-r(u).bottom,card:r(c).height,border:getComputedStyle(f).borderTopWidth,scrollable:s.scrollHeight>s.clientHeight,atBottom:Math.abs(s.scrollHeight-s.scrollTop-s.clientHeight)<3,overflow:document.documentElement.scrollWidth>innerWidth,model:!!document.querySelector('[data-composer-model]'),context:!!document.querySelector('[data-composer-context]'),permission:!!document.querySelector('[data-composer-permission]')};})()`,
  );
  const compact =
    state.startsWith("after") &&
    viewport.width >= 900 &&
    !state.includes("split");
  const baselinesKey = JSON.stringify([
    viewport.name,
    theme,
    state.replace(/^(before|after)-/, ""),
  ]);
  if (state.startsWith("before"))
    readingLayoutBaselines.set(baselinesKey, metrics);
  else if (!compact && readingLayoutBaselines.has(baselinesKey))
    equal(
      metrics,
      readingLayoutBaselines.get(baselinesKey),
      "Mobile or workspace split must preserve exact geometry",
    );
  equal(
    await page.evaluate("!!document.querySelector('.entry-chat-reading')"),
    state.startsWith("after") && !state.includes("split"),
    "Workspace-open flag controls container enrollment",
  );
  equal(metrics.card, 84, "Existing compact composer height");
  equal(metrics.scrollable, true, "Long text remains scrollable");
  equal(metrics.atBottom, true, "Scroll reaches final response");
  equal(metrics.overflow, false, "No document horizontal overflow");
  equal(metrics.model, true, "Model control retained");
  equal(metrics.permission, true, "Permission control retained");
  if (viewport.width >= 900)
    equal(metrics.context, true, "Context retained on wide composer");
  if (compact) {
    equal(metrics.feed, 768, "Centered reading width");
    equal(metrics.composer, 768, "Composer shares reading width");
    equal(metrics.delta, 0, "Aligned reading and composer axis");
    equal(metrics.border, "0px", "No routine assistant footer divider");
    assert.ok(metrics.gap < 65, "Reduced user-to-response gap");
  } else {
    equal(metrics.border, "1px", "Existing narrow-pane footer");
    assert.ok(metrics.gap >= 65, "Existing narrow-pane spacing");
  }
  await page.evaluate("document.querySelector('#fixture-scroll').scrollTop=0");
  await page.wait("document.querySelector('[data-find-msg-id=user] img')");
  const thumbnail = await page.evaluate(
    `(()=>{const e=document.querySelector('[data-find-msg-id=user] img'),b=e.closest('button'),r=b.getBoundingClientRect(),a=document.querySelector('[data-find-msg-id=assistant] .sable-md');return {w:r.width,h:r.height,overflow:a.scrollWidth>a.clientWidth,hit:!!b&&b.getAttribute('aria-label')};})()`,
  );
  assert.equal(thumbnail.w, 52);
  assert.equal(thumbnail.h, 52);
  assert.equal(thumbnail.overflow, false);
  assert.match(thumbnail.hit, /Open fixture/);

  equal(
    await page.evaluate(
      "document.querySelectorAll('[data-find-msg-id=user] img').length",
    ),
    1,
    "User thumbnail unchanged",
  );
  await capture(page, name);
  return metrics;
}

async function textSelectorCheck(page, viewport, _theme, _state, name) {
  await focus(page, "[data-composer-model]");
  await press(page, "Enter");
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  const context = panel + ' button[aria-label^="Context"]';
  await page.wait(`document.querySelector(${JSON.stringify(context)})`);
  await delay(300);
  const geometry = await page.evaluate(
    `(()=>{const p=document.querySelector(${JSON.stringify(panel)}),r=p.getBoundingClientRect(),row=p.querySelector('button[aria-label^="Context"]'),footer=row.parentElement,f=footer.getBoundingClientRect(),list=p.querySelector('[cmdk-list]');return {height:r.height,width:r.width,top:r.top,bottom:r.bottom,left:r.left,right:r.right,viewportW:innerWidth,viewportH:innerHeight,footerHeight:f.height,footerRows:[...footer.querySelectorAll('button')].map(b=>b.innerText.trim()),listHeight:list.getBoundingClientRect().height,text:p.innerText,context:row.getAttribute('aria-label')}})()`,
  );
  await capture(page, name + "-model");
  assert.ok(
    !geometry.text.includes("Image models") && geometry.footerRows.length === 2,
    "Text selector has only Context and View usage: " +
      JSON.stringify(geometry),
  );
  assert.ok(
    geometry.footerRows[0].startsWith("Context") &&
      geometry.footerRows[1] === "View usage",
  );
  assert.ok(geometry.context.includes("95% used, near limit"));
  between(
    geometry.height,
    viewport.mobile ? 228 : 131,
    viewport.mobile ? 233 : 136,
    "Prior compact text-selector height",
  );
  between(
    geometry.footerHeight,
    viewport.mobile ? 88 : 64,
    viewport.mobile ? 90 : 66,
    "Only two compact footer rows",
  );
  assert.ok(
    geometry.text.includes("Auto") &&
      geometry.text.includes("Smart route") &&
      geometry.text.includes("A very long model name") &&
      geometry.text.includes("High"),
    "Text model controls retained",
  );

  assert.ok(
    geometry.left >= -1 &&
      geometry.right <= geometry.viewportW + 1 &&
      geometry.top >= -1 &&
      geometry.bottom <= geometry.viewportH + 1,
    "Selector stays within viewport",
  );
  await focus(page, context);
  await press(page, "Enter");
  await page.wait(
    "document.activeElement.getAttribute('aria-label')==='Back to model selection'",
  );
  await bodyContains(page, "Cache write");
  await press(page, "Enter");
  await page.wait(`document.activeElement.matches(${JSON.stringify(context)})`);
  await activate(
    page,
    `[...document.querySelectorAll(${JSON.stringify(panel + " button")})].find(b=>b.innerText.trim()==='View usage')`,
  );
  await bodyContains(page, "Usage");
  await activate(
    page,
    `[...document.querySelectorAll(${JSON.stringify(panel + " button")})].find(b=>b.innerText.trim()==='Usage')`,
  );
  await page.wait(`document.querySelector(${JSON.stringify(context)})`);
  await press(page, "Escape");
  await page.wait(`!document.querySelector(${JSON.stringify(panel)})`);
  // The pre-existing desktop close callback returns to the composer draft.
  // The mobile drawer returns to its own model trigger.
  await page.wait(
    viewport.mobile
      ? "document.activeElement.hasAttribute('data-composer-model')"
      : "document.activeElement.matches('.sable-cmp-card textarea')",
  );
  return geometry;
}

async function offlineComposerCheck(page, viewport, theme, state, name) {
  await page.wait("document.querySelector('.sable-cmp-card textarea')");
  const kind = state.slice("offline-composer-".length);
  const action =
    kind === "shell"
      ? "Run command"
      : kind === "stop"
        ? "Stop response"
        : kind === "queue"
          ? "Queue message"
          : kind === "inbox"
            ? "Send to agent inbox"
            : "Send message";
  const selector = `button[aria-label="${action}"]`;
  const read = () =>
    page.evaluate(`(() => {
    const card=document.querySelector('.sable-cmp-card'), notice=[...document.querySelectorAll('[role=status]')].find(n=>n.innerText.includes('Offline')), b=notice?.getBoundingClientRect();
    const button=document.querySelector('${selector}'), inbox=document.querySelector('button[aria-label="Send to agent inbox"]');
    return {notice:notice?.innerText,noticeHeight:b?.height,cardHeight:card.getBoundingClientRect().height,toolbarHeight:card.querySelector('.composer-controls').getBoundingClientRect().height,draft:card.querySelector('textarea').value,editable:!card.querySelector('textarea').disabled&&!card.querySelector('form').inert,disabled:button?.disabled,inboxDisabled:inbox?.disabled,calls:window.fixtureCalls.filter(c=>['send','shell','queue','inbox','stop'].includes(c[0])),overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  const before = await read();
  assert.ok(
    before.editable && !before.overflow && before.notice?.includes("Offline"),
    "Draft stays editable and offline status visible",
  );
  if (offlineComposerBaseline) {
    equal(
      before.disabled,
      false,
      "Pre-fix known offline action remains enabled",
    );
    if (kind === "queue")
      equal(
        before.inboxDisabled,
        false,
        "Pre-fix inbox remains enabled while offline",
      );
    await activate(page, `document.querySelector('${selector}')`);
    await page.wait(`window.fixtureCalls.some(c=>c[0]==='${kind}')`);
    if (kind === "shell")
      equal(
        (await read()).draft,
        "",
        "Pre-fix offline shell eagerly clears draft",
      );
  } else {
    equal(before.disabled, true, "Known offline action blocked");
    if (kind === "queue")
      equal(before.inboxDisabled, true, "Known offline inbox blocked");
    assert.ok(
      before.noticeHeight <= 36 && !before.notice.includes("Durable stream"),
      "Compact truthful status",
    );
    await page.evaluate(
      `document.querySelector('${selector}').click();document.querySelector('.sable-cmp-card form').requestSubmit()`,
    );
    if (kind === "queue")
      await page.evaluate(
        "document.querySelector('button[aria-label=\"Send to agent inbox\"]').click()",
      );
    await delay(80);
    const blocked = await read();
    equal(blocked.calls, [], "No network-intent callbacks while offline");
    equal(blocked.draft, before.draft, "Draft retained (including shell)");
    await page.evaluate("window.fixtureComposerConnection(true)");
    await page.wait(`!document.querySelector('${selector}').disabled`);
    const connected = await read();
    equal(connected.calls, [], "Reconnect does not auto-submit");
    equal(connected.draft, before.draft, "Draft survives reconnect");
    assert.ok(!connected.notice, "Offline label cleared on online hint");
    // A false navigator hint can arrive before React observes the event.
    // Explicitly test direct handler recheck while the DOM looks enabled.
    await page.evaluate(
      `window.fixtureComposerConnection(false,false);document.querySelector('${selector}').click();document.querySelector('.sable-cmp-card form').requestSubmit();window.fixtureComposerConnection(true,false)`,
    );
    equal(
      (await read()).calls,
      [],
      "Action rechecks known-offline hint before stale UI event",
    );
    equal(
      (await read()).draft,
      before.draft,
      "Stale-control click retains draft",
    );
    let expectedCalls = 1;
    if (kind === "send") {
      await page.evaluate("window.fixtureRejectNextComposerSend()");
      await activate(page, `document.querySelector('${selector}')`);
      await page.wait(
        "window.fixtureCalls.filter(c=>c[0]==='send').length===1",
      );
      await page.wait(`!document.querySelector('${selector}').disabled`);
      equal(
        (await read()).draft,
        before.draft,
        "Online hint does not imply server acceptance",
      );
      expectedCalls = 2;
    }
    await activate(page, `document.querySelector('${selector}')`);
    await page.wait(
      `window.fixtureCalls.filter(c=>c[0]==='${kind}').length===${expectedCalls}`,
    );
    equal(
      (await read()).calls.length,
      expectedCalls,
      "Only explicit retry action invoked",
    );
    // Exercise transition back offline while already mounted; the guarded
    // button and submit path remain blocked, not just initial mount.
    await page.evaluate("window.fixtureComposerConnection(false)");
    await page.wait(
      "[...document.querySelectorAll('[role=status]')].some(n=>n.innerText.includes('Offline'))",
    );
    equal(
      (await read()).calls.length,
      expectedCalls,
      "No automatic extra request on disconnect",
    );
  }
  await capture(page, name);
  return before;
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

const hubViewports = [320, 375, 390, 768, 1440].map((width) => ({
  name: `width${width}`,
  width,
  height: width < 768 ? 640 : 900,
  mobile: width < 768,
  panelWidth: "100%",
}));
const byText = (selector, label) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
async function activate(page, expression) {
  await page.wait(`Boolean(${expression})`);
  await page.evaluate(
    `(${expression}).scrollIntoView({block:"nearest"});(${expression}).focus()`,
  );
  await press(page, "Enter");
}
async function bodyContains(page, text) {
  await page.wait(`document.body.innerText.includes(${JSON.stringify(text)})`);
}
async function dialogCheck(page, name) {
  await page.wait(
    "document.querySelector('[role=dialog] .managed-dialog-footer')",
  );
  await delay(250);
  const measure = () =>
    page.evaluate(`(() => {
    const dialog=document.querySelector('[role=dialog]'), body=dialog.querySelector('.managed-dialog-body'), footer=dialog.querySelector('.managed-dialog-footer');
    const d=dialog.getBoundingClientRect(), f=footer.getBoundingClientRect();
    return {left:d.left,right:d.right,top:d.top,bottom:d.bottom,footerTop:f.top,footerBottom:f.bottom,bodyWidth:body.clientWidth,bodyScrollWidth:body.scrollWidth,bodyHeight:body.clientHeight,bodyScrollHeight:body.scrollHeight,scrollTop:body.scrollTop};
  })()`);
  const initial = await measure();
  assert.ok(
    initial.left >= 0 &&
      initial.right <= (await page.evaluate("innerWidth")) &&
      initial.top >= 0 &&
      initial.bottom <= (await page.evaluate("innerHeight")) + 1,
    "Dialog within viewport",
  );
  assert.ok(
    initial.footerBottom <= initial.bottom + 1 &&
      initial.footerTop >= initial.top,
    "Sticky footer visible",
  );
  assert.ok(
    initial.bodyScrollWidth <= initial.bodyWidth + 1,
    "Dialog body no horizontal overflow",
  );
  await capture(page, name);
  await page.evaluate(
    "document.querySelector('[role=dialog] .managed-dialog-body').scrollTop=100000",
  );
  const scrolled = await measure();
  if (initial.bodyScrollHeight > initial.bodyHeight + 1)
    assert.ok(scrolled.scrollTop > 0, "Overflowing dialog body really scrolls");
  equal(
    scrolled.footerTop,
    initial.footerTop,
    "Footer stays fixed as form scrolls",
  );
  return initial;
}
async function hubGeometry(page) {
  const metrics = await page.evaluate(`(() => {
    const root=document.querySelector('#root'), accessible=[...root.querySelectorAll('button.managed-hub-action,a.managed-hub-action')].filter(el=>el.getBoundingClientRect().height);
    return {overflow:document.documentElement.scrollWidth>innerWidth,clipped:[...root.querySelectorAll('h1,h2,button.managed-hub-action,a.managed-hub-action')].filter(el=>{const r=el.getBoundingClientRect();return r.left<0||r.right>innerWidth+1}).map(el=>el.textContent.trim()),targets:accessible.map(el=>{const r=el.getBoundingClientRect();return {label:el.getAttribute('aria-label')||el.textContent.trim(),width:r.width,height:r.height}})};
  })()`);
  equal(metrics.overflow, false, "No page overflow");
  equal(metrics.clipped, [], "No clipped headings or actions");
  assert.ok(
    metrics.targets.every((t) => t.width >= 24 && t.height >= 24),
    "Minimum action targets",
  );
  return metrics;
}
async function reviewCheck(page, viewport, theme, state, name) {
  await bodyContains(page, "PR reviews");
  assert.ok(
    !(await page.evaluate(
      "document.body.innerText.includes('Review history and findings, with the complete agent conversation')",
    )),
    "Review history must not repeat the header explanation",
  );
  const request = byText("header button", "Request review");
  if (state === "error") {
    await bodyContains(page, "Review history unavailable");
    assert.ok(
      !(await page.evaluate(
        "document.body.innerText.includes('No reviews recorded yet')",
      )),
    );
  } else if (state === "empty") {
    await bodyContains(page, "No reviews recorded yet");
  } else {
    await bodyContains(page, "Fix a long pull request title");
    assert.ok(
      await page.evaluate(
        "document.querySelector('a[href=\"/chats/fixture-review-chat\"]')!==null",
      ),
    );
    const top = await page.evaluate(
      "document.querySelector('[aria-label=\"Review history\"] h2').getBoundingClientRect().top",
    );
    if (state === "active")
      assert.ok(
        top < viewport.height / 2,
        "Mobile history first, not below request form",
      );
    assert.ok(await page.evaluate("!document.querySelector('[role=dialog]')"));
  }
  await page.wait(
    `(${request}) && (${request}).disabled===${state === "denied"}`,
  );
  const metrics = await hubGeometry(page);
  await capture(page, name);
  if (state === "active") {
    await activate(page, request);
    await bodyContains(page, "Request a review");
    await bodyContains(page, "Reviews use model credits");
    metrics.request = await dialogCheck(page, name + "-request");
    await activate(
      page,
      byText("[role=dialog] button", "Enter a PR number instead"),
    );
    await page.wait(
      "document.querySelector('[role=dialog] input[placeholder=\"e.g. 600\"]')",
    );
    await press(page, "Escape");
    await page.wait(
      `!document.querySelector('[role=dialog]') && document.activeElement===${request}`,
    );
    await activate(
      page,
      "document.querySelector('[aria-label=\"Review settings\"]')",
    );
    metrics.settings = await dialogCheck(page, name + "-settings");
    await press(page, "Escape");
    await page.wait(
      "document.activeElement.getAttribute('aria-label')==='Review settings'",
    );
  } else if (state === "denied") {
    await activate(
      page,
      "document.querySelector('[aria-label=\"Review settings\"]')",
    );
    metrics.settings = await dialogCheck(page, name + "-settings");
    const save = byText("[role=dialog] button", "Save settings");
    assert.ok(await page.evaluate(`(${save}).disabled`));
    for (const field of ["enabled", "triggerOnMention"]) {
      await activate(
        page,
        `document.querySelector('#review-setting-${field}')`,
      );
      await page.wait(
        `document.querySelector('#review-setting-${field}').getAttribute('aria-checked')==='false'`,
      );
    }
    assert.ok(
      await page.evaluate(`!(${save}).disabled`),
      "Safe disable remains possible",
    );
    await activate(page, save);
    await bodyContains(page, "Review settings saved");
    await press(page, "Escape");
    await page.wait("!document.querySelector('[role=dialog]')");
    await activate(page, byText("button", "Stop"));
    await bodyContains(page, "Cancelled");
    const calls = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='managed-mutation').map(c=>c[1])",
    );
    equal(
      calls.map((x) => x.path),
      ["/api/github/pr-reviews/config", "/api/github/pr-reviews/review2/stop"],
      "Only safe mocked changes",
    );
    equal(calls[0].body.enabled, false, "Auto-review disabled");
    equal(calls[0].body.triggerOnMention, false, "Mention trigger disabled");
  } else if (state === "stale") {
    await page.evaluate("window.fixtureFailRefresh()");
    await activate(
      page,
      "document.querySelector('[aria-label=\"Refresh reviews\"]')",
    );
    await bodyContains(page, "Showing the last loaded reviews.");
    assert.ok(
      await page.evaluate(
        "document.querySelector('a[href=\"/chats/fixture-review-chat\"]')!==null",
      ),
    );
  }
  if (state !== "denied")
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='managed-mutation').length",
      ),
      0,
      "Read-only fixture scenarios must not submit work",
    );
  return metrics;
}
async function automationCheck(page, viewport, theme, state, name) {
  await bodyContains(page, "Automations");
  assert.ok(
    !(await page.evaluate(
      "document.body.innerText.includes('Recurring tasks that run on a schedule')",
    )),
    "Schedules must not repeat their purpose in a header paragraph",
  );
  const newButton = byText("header button", "New automation");
  if (state === "error") {
    await activate(
      page,
      "document.querySelector('[aria-label=\"Refresh automations\"]')",
    );
    await bodyContains(page, "No current results are available");
    assert.ok(
      !(await page.evaluate(
        "document.body.innerText.includes('No automations yet')",
      )),
    );
  } else if (state === "empty") {
    await bodyContains(page, "No automations yet");
  } else
    await bodyContains(
      page,
      "Repository maintenance and production incident follow-up",
    );
  equal(await page.evaluate(`(${newButton}).disabled`), state === "denied");
  const metrics = await hubGeometry(page);
  await capture(page, name);
  if (state === "active") {
    await activate(page, newButton);
    await bodyContains(page, "Runs use model credits");
    await bodyContains(page, "VM mode may use workspace time");
    await bodyContains(page, "$0.10 model spend target per run.");
    await page.wait(
      `document.querySelector('[role="dialog"] input[placeholder="No separate target"]')`,
    );
    assert.ok(
      !(await page.evaluate("document.body.innerText.includes('Model cap')")),
      "A model-spend target must not be labeled a guaranteed cap",
    );
    metrics.create = await dialogCheck(page, name + "-create");
    await press(page, "Escape");
    await page.wait(
      `!document.querySelector('[role=dialog]') && document.activeElement===${newButton}`,
    );
  } else if (state === "denied") {
    assert.ok(
      await page.evaluate(`(${byText("button", "Run now")}).disabled`),
      "Denied plan cannot Run now",
    );
    const menu =
      "document.querySelector('[aria-label^=\"Actions for Repository maintenance\"]')";
    await activate(page, menu);
    await page.wait("document.querySelector('[role=menu]')");
    const pause = byText("[role=menuitem]", "Pause");
    assert.ok(await page.evaluate(`!(${pause}).hasAttribute('data-disabled')`));
    await activate(page, pause);
    await page.wait("!document.querySelector('[role=menu]')");
    await bodyContains(page, "Paused");
    await page.wait(
      "document.querySelector('[aria-label^=\"Actions for Repository maintenance\"]')",
    );
    await activate(page, menu);
    const resume = byText("[role=menuitem]", "Resume");
    await page.wait(`(${resume})?.hasAttribute('data-disabled')`);
    for (const label of ["Edit automation", "Delete automation"])
      assert.ok(
        await page.evaluate(
          `!(${byText("[role=menuitem]", label)}).hasAttribute('data-disabled')`,
        ),
        "Paused schedule remains manageable",
      );
    await press(page, "Escape");
  } else if (state === "stale") {
    await page.evaluate("window.fixtureFailRefresh()");
    await activate(
      page,
      "document.querySelector('[aria-label=\"Refresh automations\"]')",
    );
    await bodyContains(
      page,
      "Showing the last loaded schedules and run history.",
    );
  }
  await activate(
    page,
    "[...document.querySelectorAll('button[aria-pressed]')].find(b=>b.textContent.startsWith('Run history'))",
  );
  if (state === "active" || state === "denied" || state === "stale") {
    await bodyContains(page, "The automation checked several items.");
    assert.ok(
      await page.evaluate(
        "document.querySelector('a[href=\"/chats/fixture-automation-chat\"]')!==null",
      ),
    );
    await hubGeometry(page);
    await capture(page, name + "-history");
    if (state === "denied") {
      await activate(page, byText("button", "Stop"));
      await bodyContains(page, "Cancelled");
      const calls = await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='managed-mutation').map(c=>c[1])",
      );
      equal(
        calls.map((x) => x.path),
        ["/api/automations/a1", "/api/automations/a2/runs/r2/stop"],
        "Only safe pause/stop mocked changes",
      );
      equal(calls[0].body.status, "paused", "Pause mutation only");
    }
  } else if (state === "empty") await bodyContains(page, "No runs yet");
  if (state !== "denied")
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='managed-mutation').length",
      ),
      0,
      "Read-only fixture scenarios must not submit work",
    );
  return metrics;
}

async function chatNoticesCheck(page, viewport, theme, state, name) {
  await page.wait("document.querySelector('#chat-notices-fixture')");
  const text = () => page.evaluate("document.body.innerText");
  const clickNoticeAction = async (label) => {
    assert.ok(
      await page.evaluate(
        `(()=>{const button=[...document.querySelectorAll('[data-chat-notice] button')].find(b=>b.textContent.trim()===${JSON.stringify(label)});if(!button)return false;button.click();return true;})()`,
      ),
      "Missing notice action: " + label,
    );
  };
  if (state === "reserved-live") {
    await bodyContains(page, "Starting workspace");
    await page.wait(
      "document.querySelector('.sable-work-head[data-live]') && document.querySelector('.sable-work-head[data-live]').innerText.includes('Starting workspace')",
    );
    const line = await page.evaluate(
      "document.querySelector('.sable-work-head[data-live]').innerText",
    );
    assert.ok(line.includes("3 steps") && /[0-9]+s/.test(line), line);
    equal(
      await page.evaluate(
        "Boolean(document.querySelector('#fixture-composer-notices [data-chat-notice]'))",
      ),
      false,
      "Ordinary active reservation must not create a second notice",
    );
    equal(
      (await text()).split("Starting workspace").length - 1,
      1,
      "Only one workspace start status",
    );
  } else if (state === "reserved-idle") {
    await bodyContains(page, "Starting workspace");
    assert.ok(
      await page.evaluate(
        "!document.querySelector('#fixture-transcript').innerText.includes('Starting workspace')",
      ),
    );
    const label = await page.evaluate(
      "document.querySelector('#fixture-composer-notices [data-chat-notice]').getBoundingClientRect().height",
    );
    assert.ok(label <= 28, "Idle reservation label must stay compact");
  } else if (state === "reserved-awaiting") {
    await bodyContains(page, "Waiting for you");
    await bodyContains(page, "Starting workspace");
  } else if (
    [
      "reserved-error",
      "waiting-error",
      "waiting-error-away",
      "uncertain-error",
    ].includes(state)
  ) {
    await bodyContains(
      page,
      state === "uncertain-error"
        ? "Workspace needs verification"
        : "Workspace status unavailable",
    );
    const notice = "#fixture-composer-notices [data-chat-notice]";
    const check = notice + " button[aria-busy]";
    assert.ok(!(await text()).includes("Starting workspace"));
    assert.ok(!(await text()).includes("Position 2"));
    assert.ok(!(await text()).includes("Retry request"));
    assert.equal(
      (await text()).includes("Cancel"),
      state.startsWith("waiting-error"),
    );
    assert.equal(
      await page.evaluate(
        `!!document.querySelector(${JSON.stringify(notice + " .animate-spin")})`,
      ),
      false,
    );
    await focus(page, check);
    await press(page, "Enter");
    await page.wait(
      "typeof window.fixtureReleaseAdmissionStatus === 'function'",
    );
    await bodyContains(page, "Checking…");
    assert.equal(
      await page.evaluate(
        `document.activeElement===document.querySelector(${JSON.stringify(check)})`,
      ),
      true,
    );
    await press(page, "Enter");
    await page.evaluate(
      `document.querySelector(${JSON.stringify(check)}).click()`,
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>x[0]==='check-admission-status').length",
      ),
      1,
    );
    await page.evaluate("window.fixtureReleaseAdmissionStatus()");
    await page.wait(
      `document.querySelector(${JSON.stringify(check)}).getAttribute('aria-busy')==='false'`,
    );
    assert.ok(!(await text()).includes("Starting workspace"));
    assert.ok(!(await text()).includes("Retry request"));
    await press(page, "Enter");
    await page.wait(
      "typeof window.fixtureReleaseAdmissionStatus === 'function'",
    );
    if (state.startsWith("waiting-error")) {
      // A successful concurrent poll can clear the stale receipt while the
      // explicitly requested status GET still has not settled.
      if (state === "waiting-error-away")
        await focus(page, "#fixture-other-control");
      await page.evaluate("window.fixtureRecoverAdmissionStatus()");
      await bodyContains(page, "Retry request");
      const waitingActions = `${notice} button`;
      assert.equal(
        await page.evaluate(
          `Array.from(document.querySelectorAll(${JSON.stringify(waitingActions)})).every(button=>button.disabled)`,
        ),
        true,
        "All mutations disabled until the explicit read settles",
      );
      await page.evaluate(
        `Array.from(document.querySelectorAll(${JSON.stringify(waitingActions)})).forEach(button=>button.click())`,
      );
      equal(
        await page.evaluate(
          "window.fixtureCalls.filter(x=>['cancel','retry-admission'].includes(x[0])).length",
        ),
        0,
      );
    }
    await page.evaluate("window.fixtureReleaseAdmissionStatus()");
    if (state === "uncertain-error") {
      // The transport is verified again, but its authoritative status is
      // still uncertain. Keep the read-only action and keyboard focus.
      await page.wait(
        `document.querySelector(${JSON.stringify(check)})?.getAttribute('aria-busy')==='false'`,
      );
      equal(
        await page.evaluate(
          `document.activeElement===document.querySelector(${JSON.stringify(check)})`,
        ),
        true,
      );
    } else {
      await page.wait(`!document.querySelector(${JSON.stringify(check)})`);
    }
    if (state === "reserved-error") {
      await bodyContains(page, "Starting workspace");
      equal(
        await page.evaluate(
          "!!document.querySelector('#fixture-composer-notices [data-chat-notice]')",
        ),
        false,
      );
    } else if (state.startsWith("waiting-error")) {
      await bodyContains(page, "Position 2");
      await bodyContains(page, "Retry request");
      await page.wait(
        `Array.from(document.querySelectorAll(${JSON.stringify(notice + " button")})).every(button=>!button.disabled)`,
      );
      assert.equal(
        await page.evaluate(
          state === "waiting-error-away"
            ? "document.activeElement===document.querySelector('#fixture-other-control')"
            : "document.activeElement?.textContent.trim()==='Retry request'",
        ),
        true,
        "Restore keyboard focus only when the removed status button owned it",
      );
    } else {
      await bodyContains(page, "Workspace needs verification");
      assert.ok(!(await text()).includes("Retry request"));
    }
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>['cancel','retry-admission'].includes(x[0])).length",
      ),
      0,
    );
  } else if (state === "waiting") {
    await bodyContains(page, "Position 2");
    await clickNoticeAction("Cancel");
    await clickNoticeAction("Retry request");
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>['cancel','retry-admission'].includes(x[0]))",
      ),
      [
        ["cancel", true],
        ["retry-admission", "fixture-admission"],
      ],
    );
  } else if (state === "uncertain-readonly-hook") {
    const check =
      "#fixture-composer-notices [data-chat-notice] button[aria-busy]";
    await bodyContains(page, "Workspace needs verification");
    await focus(page, check);
    await press(page, "Enter");
    await page.wait("typeof window.fixtureReleaseObservation==='function'");
    await bodyContains(page, "Checking…");
    // No second GET while the read is held.
    await page.evaluate(
      `document.querySelector(${JSON.stringify(check)}).click()`,
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>x[0]==='admission-get').length",
      ),
      2,
    );
    await page.evaluate("window.fixtureReleaseObservation()");
    await bodyContains(
      page,
      "Status check failed. No replacement until verified.",
    );
    await page.wait(
      `document.querySelector(${JSON.stringify(check)})?.getAttribute('aria-busy')==='false'`,
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>['admission-settled','lifecycle-sync-spy','cancel','retry-admission'].includes(x[0])).length",
      ),
      0,
    );
    await press(page, "Enter");
    await page.wait("typeof window.fixtureReleaseObservation==='function'");
    await page.evaluate("window.fixtureReleaseObservation()");
    await bodyContains(
      page,
      "Last check: no pending request. Workspace unverified.",
    );
    await page.wait(
      `document.querySelector(${JSON.stringify(check)})?.getAttribute('aria-busy')==='false'`,
    );
    equal(
      await page.evaluate(
        `document.activeElement===document.querySelector(${JSON.stringify(check)})`,
      ),
      true,
    );
    assert.ok(
      await page.evaluate(
        `(()=>{const n=document.querySelector(${JSON.stringify(check)}).closest('[data-chat-notice]');return n.getBoundingClientRect().height<=94&&n.scrollWidth<=n.clientWidth+2})()`,
      ),
      "Manual observation remains contained and compact",
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>['admission-settled','lifecycle-sync-spy','cancel','retry-admission'].includes(x[0])).length",
      ),
      0,
    );
    // Simulate independent ordinary SWR poll; the normal null-settlement
    // path remains intact and is the only cause of the follow-on sync spy.
    await page.evaluate("window.fixtureNormalAdmissionPoll()");
    await bodyContains(page, "No pending admission in live view");
    await page.wait(
      "window.fixtureCalls.filter(x=>x[0]==='lifecycle-sync-spy').length===1",
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>x[0]==='admission-settled').length",
      ),
      1,
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>['cancel','retry-admission'].includes(x[0])).length",
      ),
      0,
    );
  } else if (state === "uncertain") {
    await bodyContains(page, "Workspace needs verification");
    assert.ok(!(await text()).includes("Retry request"));
    const notice = "#fixture-composer-notices [data-chat-notice]";
    const check = notice + " button[aria-busy]";
    assert.equal(
      await page.evaluate(`!!document.querySelector(${JSON.stringify(check)})`),
      true,
      "Verified uncertain workspace must offer read-only status check",
    );
    equal(
      await page.evaluate(
        `document.querySelectorAll(${JSON.stringify(notice + " button")}).length`,
      ),
      1,
    );
    assert.ok(!(await text()).includes("Cancel"));
    assert.ok(!(await text()).includes("Starting workspace"));
    await focus(page, check);
    await press(page, "Enter");
    await page.wait(
      "typeof window.fixtureReleaseAdmissionStatus === 'function'",
    );
    await bodyContains(page, "Checking…");
    await press(page, "Enter");
    await page.evaluate(
      `document.querySelector(${JSON.stringify(check)}).click()`,
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>x[0]==='check-admission-status').length",
      ),
      1,
    );
    await page.evaluate("window.fixtureReleaseAdmissionStatus()");
    await page.wait(
      `document.querySelector(${JSON.stringify(check)})?.getAttribute('aria-busy')==='false'`,
    );
    equal(
      await page.evaluate(
        `document.activeElement===document.querySelector(${JSON.stringify(check)})`,
      ),
      true,
    );
    await bodyContains(page, "Workspace needs verification");
    assert.ok(!(await text()).includes("Retry request"));
    const compactHeight = await page.evaluate(
      `document.querySelector(${JSON.stringify(notice)}).getBoundingClientRect().height`,
    );
    assert.ok(
      compactHeight <= 76,
      "Uncertain status check must remain compact: " + compactHeight,
    );
    // A later explicit GET yields verified waiting status; while that GET
    // is still settling, retry/cancel must remain disabled. No mutation.
    await press(page, "Enter");
    await page.wait(
      "typeof window.fixtureResolveUncertainAdmission === 'function'",
    );
    await page.evaluate("window.fixtureResolveUncertainAdmission()");
    await bodyContains(page, "Retry request");
    equal(
      await page.evaluate(
        `Array.from(document.querySelectorAll(${JSON.stringify(notice + " button")})).every(b=>b.disabled)`,
      ),
      true,
    );
    await page.evaluate(
      `Array.from(document.querySelectorAll(${JSON.stringify(notice + " button")})).forEach(b=>b.click())`,
    );
    await page.evaluate("window.fixtureReleaseAdmissionStatus()");
    await page.wait(
      `Array.from(document.querySelectorAll(${JSON.stringify(notice + " button")})).every(b=>!b.disabled)`,
    );
    await page.wait(
      "document.activeElement?.textContent.trim()==='Retry request'",
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>x[0]==='check-admission-status').length",
      ),
      2,
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>['cancel','retry-admission'].includes(x[0])).length",
      ),
      0,
    );
  } else if (state.endsWith("terminal-stops")) {
    await bodyContains(page, "Prior answer is still here.");
    await bodyContains(page, "Step limit reached");
    await bodyContains(page, "Model request interrupted");
    await bodyContains(page, "Send a follow-up or switch models.");
    await bodyContains(page, "Existing model progress is preserved.");
    await bodyContains(page, "Usage cost unverified");
    await bodyContains(page, "Any recorded cost is a lower bound.");
    const usageNotice = await page.evaluate(
      `(()=>{const node=document.querySelector('[data-find-msg-id="fixture-usage-uncertain"] [data-chat-notice]');if(!node)return null;return {role:node.getAttribute('role'),actions:node.querySelectorAll('button,a').length,title:node.querySelector('.font-medium.text-foreground')?.textContent,detail:node.innerText}})()`,
    );
    assert.equal(usageNotice?.role, "alert");
    assert.equal(usageNotice?.actions, 0);
    assert.equal(usageNotice?.title, "Usage cost unverified");
    assert.ok(
      usageNotice?.detail.includes("Any recorded cost is a lower bound."),
    );
    assert.ok(
      !usageNotice?.detail.includes(
        "complete usage cost could not be verified",
      ),
    );
    const rendered = await text();
    equal(rendered.split("Step limit reached").length - 1, 2);
    equal(rendered.split("Model request interrupted").length - 1, 2);
    assert.ok(
      !rendered.includes("This turn reached its step limit before finishing."),
    );
    equal(
      rendered.split("The model request was interrupted before finishing.")
        .length - 1,
      1,
      "Real matching model prose is preserved; marked synthetic copy is absent",
    );
    assert.ok(
      await page.evaluate(
        `document.querySelector('[data-find-msg-id="fixture-real-output"]').innerText.includes('The model request was interrupted before finishing.')`,
      ),
    );
    assert.equal(
      await page.evaluate(
        "document.querySelectorAll('#fixture-transcript [data-chat-notice]').length",
      ),
      5,
    );
    assert.equal(
      await page.evaluate(
        "document.querySelectorAll('#fixture-transcript [data-chat-notice] a[href^=\"/settings/\"]').length",
      ),
      0,
    );
    const work = '[data-find-msg-id="fixture-budget"] .sable-work-head';
    const workButton = work + " button";
    await page.wait(`document.querySelector(${JSON.stringify(workButton)})`);
    assert.ok(
      (
        await page.evaluate(
          `document.querySelector(${JSON.stringify(work)}).innerText`,
        )
      ).includes("3 steps"),
    );
    const explore = '[data-find-msg-id="fixture-budget"] .sable-explore-row';
    if (
      await page.evaluate(
        `document.querySelector(${JSON.stringify(workButton)}).getAttribute('aria-expanded')==='false'`,
      )
    )
      await activate(
        page,
        `document.querySelector(${JSON.stringify(workButton)})`,
      );
    await page.wait(`document.querySelector(${JSON.stringify(explore)})`);
    await focus(page, explore);
    await press(page, "Enter");
    await bodyContains(page, "file-0.ts");
    equal(
      await page.evaluate(
        `document.querySelector(${JSON.stringify(explore)}).getAttribute('aria-expanded')`,
      ),
      "true",
      "Tool evidence stays expandable after a compact stop",
    );
  } else if (["limits", "readonly-limits", "unowned-limits"].includes(state)) {
    await bodyContains(page, "Partial answer survives.");
    await bodyContains(page, "5-hour limit reached");
    await bodyContains(page, "Workspace needs verification");
    assert.ok(
      !(await text()).includes("add $5 Extra Credits"),
      "Synthetic server copy must not be duplicated in assistant prose",
    );
    equal(
      await page.evaluate(
        `document.querySelectorAll('[data-chat-notice] a[href="/settings/usage"]').length`,
      ),
      state === "limits" ? 2 : 0,
    );
    equal(
      await page.evaluate(
        `document.querySelectorAll('[data-chat-notice] a[href="/settings/billing"]').length`,
      ),
      0,
    );
  } else if (["recovery", "readonly-recovery"].includes(state)) {
    await bodyContains(page, "Partial answer survives.");
    await bodyContains(page, "Workspace setup needs recovery");
    await bodyContains(
      page,
      "Previous setup ended; no replacement was started.",
    );
    await bodyContains(page, "Previous workspace needs recovery");
    await bodyContains(
      page,
      "Old provider retired. File recovery is unverified.",
    );
    assert.ok(
      !(await text()).includes(
        "Original workspace reference retained. Contact support.",
      ),
    );
    assert.ok(!(await text()).includes("Retry request"));
    const reports =
      "[...document.querySelectorAll('[data-chat-notice] button')].filter(b=>b.innerText.trim()==='Report issue')";
    equal(
      await page.evaluate(`${reports}.length`),
      state === "recovery" ? 2 : 0,
    );
    const reportPosts =
      "window.fixtureCalls.filter(x=>x[0]==='recovery-feedback-submit')";
    const submit =
      "[...document.querySelectorAll('[role=dialog] button')].find(b=>b.innerText.trim()==='Send feedback')";
    const draft = () =>
      page.evaluate(
        `(()=>{const d=document.querySelector('[role=dialog]');return {title:d.querySelector('#feedback-subject-input').value,message:d.querySelector('textarea').value,selected:[...d.querySelectorAll('button[aria-pressed=true]')].map(b=>b.innerText.trim())}})()`,
      );
    const chatPath = "/chats/fixtureChat0123456789";
    const setChatLocation = () =>
      page.evaluate(
        `history.replaceState(null,"",${JSON.stringify(chatPath + "?token=fixture-only-query#fixture-only-fragment")})`,
      );
    const setupDraft = {
      title: "Workspace setup needs recovery",
      message: `Previous workspace setup ended before recovery could be verified. No replacement workspace was started.\n\nChat: ${chatPath}`,
      selected: ["Bug report", "Neutral"],
    };
    await setChatLocation();
    if (state === "recovery") {
      await activate(page, `${reports}[0]`);
      await page.wait("Boolean(document.querySelector('[role=dialog]'))");
      await bodyContains(page, "Send feedback");
      await bodyContains(page, "Experience (optional)");
      const dialog = await page.evaluate(
        `(()=>{const d=document.querySelector('[role=dialog]'),r=d.getBoundingClientRect();return {fits:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight,containsFocus:d.contains(document.activeElement)}})()`,
      );
      assert.ok(dialog.fits && dialog.containsFocus, JSON.stringify(dialog));
      equal(await draft(), setupDraft);
      equal(
        await page.evaluate(`${reportPosts}.length`),
        0,
        "No automatic submission",
      );
      for (const [selector, value] of [
        ["#feedback-subject-input", "Edited fixture subject"],
        [
          "#feedback-details-textarea",
          `Edited fixture details\n\nChat: ${chatPath}`,
        ],
      ]) {
        await focus(page, selector);
        await page.evaluate(
          `document.querySelector(${JSON.stringify(selector)}).select()`,
        );
        await page.send("Input.insertText", { text: value });
      }
      for (const label of ["General", "Needs work"])
        await activate(
          page,
          `[...document.querySelectorAll('[role=dialog] button')].find(b=>b.innerText.trim()===${JSON.stringify(label)})`,
        );
      const edited = {
        title: "Edited fixture subject",
        message: `Edited fixture details\n\nChat: ${chatPath}`,
        selected: ["General", "Needs work"],
      };
      equal(await draft(), edited);
      await press(page, "Escape");
      await page.wait("!document.querySelector('[role=dialog]')");
      await page.wait(`document.activeElement===${reports}[0]`);
      equal(await page.evaluate(`${reportPosts}.length`), 0);
      await page.evaluate(
        `history.replaceState(null,"","/settings/usage?token=fixture-only-query#fixture-only-fragment")`,
      );
      await activate(page, `${reports}[1]`);
      await page.wait("Boolean(document.querySelector('[role=dialog]'))");
      equal(
        await draft(),
        {
          title: "Previous workspace needs recovery",
          message:
            "The previous workspace belongs to a retired provider. File recovery is unverified.",
          selected: ["Bug report", "Neutral"],
        },
        "No cross-notice draft or unsafe path",
      );
      await press(page, "Escape");
      await page.wait("!document.querySelector('[role=dialog]')");
      await setChatLocation();
      await activate(page, `${reports}[0]`);
      await page.wait("Boolean(document.querySelector('[role=dialog]'))");
      equal(await draft(), edited, "Same-notice draft retained");
      await activate(page, submit);
      await page.wait(`${reportPosts}.length===1`);
      await page.evaluate(
        "document.querySelector('[role=dialog] form').requestSubmit()",
      );
      await delay(200);
      equal(
        await page.evaluate(`${reportPosts}.length`),
        1,
        "No duplicate pending submit",
      );
      await page.evaluate("window.releaseFixtureRecoveryFeedback()");
      await bodyContains(page, "Could not send feedback. Try again.");
      equal(await draft(), edited, "Failed submission preserves edits");
      await activate(page, submit);
      await page.wait(`${reportPosts}.length===2`);
      equal(
        await page.evaluate(`${reportPosts}.map(x=>x[1])`),
        Array.from({ length: 2 }, () => ({
          category: "general",
          sentiment: "bad",
          title: edited.title,
          message: edited.message,
        })),
      );
      await page.evaluate("window.releaseFixtureRecoveryFeedback()");
      await page.wait("!document.querySelector('[role=dialog]')");
      await page.wait(`document.activeElement===${reports}[0]`);
      await activate(page, `${reports}[0]`);
      await page.wait("Boolean(document.querySelector('[role=dialog]'))");
      equal(await draft(), setupDraft, "Known success resets the exact preset");
      await press(page, "Escape");
      await page.wait("!document.querySelector('[role=dialog]')");
      const nestedPath =
        "/sessions/fixtureSession0123456789/chats/fixtureOther0123456789";
      await page.evaluate(
        `history.replaceState(null,"",${JSON.stringify(nestedPath)})`,
      );
      await activate(page, `${reports}[0]`);
      await page.wait("Boolean(document.querySelector('[role=dialog]'))");
      equal(
        await draft(),
        {
          ...setupDraft,
          message: setupDraft.message.replace(chatPath, nestedPath),
        },
        "Recognized route change cannot reuse earlier chat context",
      );
      await press(page, "Escape");
      await page.wait("!document.querySelector('[role=dialog]')");
      equal(
        await page.evaluate(`${reportPosts}.length`),
        2,
        "Reopen does not submit",
      );
    }
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>x[0]==='fetch'&&x[1].startsWith('/api/sandbox')).length",
      ),
      0,
      "Reporting must not touch a workspace",
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>x[0]==='fetch'&&x[1]==='/api/feedback').length",
      ),
      state === "recovery" ? 2 : 0,
    );
  } else if (state === "transport") {
    await bodyContains(page, "Retry");
    assert.ok(!(await text()).includes("fixture-internal"));
    await clickNoticeAction("Retry");
    equal(
      await page.evaluate("window.fixtureCalls.filter(x=>x[0]==='retry')"),
      [["retry", true]],
    );
  } else if (state === "reconnecting") {
    await bodyContains(page, "Reconnecting to live stream");
  } else if (state === "gate") {
    await bodyContains(page, "Use free model");
    await clickNoticeAction("Use free model");
    await clickNoticeAction("View options");
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(x=>['free-model','view-options'].includes(x[0]))",
      ),
      [
        ["free-model", true],
        ["view-options", true],
      ],
    );
  }
  assert.ok(
    !(await text()).includes(
      "Capacity is reserved. Entry is preparing the workspace.",
    ),
  );
  const geometry = await page.evaluate(
    `(()=>{const host=document.querySelector('#chat-notices-fixture').getBoundingClientRect(),notices=[...document.querySelectorAll('[data-chat-notice]')];return {overflow:document.documentElement.scrollWidth>innerWidth,contained:notices.every(e=>{let b=e.getBoundingClientRect();return b.left>=host.left&&b.right<=host.right&&e.scrollWidth<=e.clientWidth+2}),neutral:notices.every(e=>!/(text|bg|border)-(red|destructive)/.test(e.outerHTML)),actions:notices.flatMap(e=>[...e.querySelectorAll('button,a')].map(x=>{const b=x.getBoundingClientRect();return {width:b.width,height:b.height}})),composerNoticeBoxes:[...document.querySelectorAll('#fixture-composer-notices [data-chat-notice]')].map(e=>{const r=e.getBoundingClientRect();return {width:r.width,height:r.height,text:e.innerText,actionRows:[...e.querySelectorAll('button')].map(b=>Math.round(b.getBoundingClientRect().top-r.top))}})}})()`,
  );
  assert.ok(
    !geometry.overflow && geometry.contained && geometry.neutral,
    JSON.stringify(geometry),
  );
  assert.ok(
    geometry.actions.every((a) => a.width >= 24 && a.height >= 32),
    JSON.stringify(geometry.actions),
  );
  if (state === "waiting" || state.startsWith("waiting-error")) {
    equal(geometry.composerNoticeBoxes.length, 1);
    assert.ok(
      geometry.composerNoticeBoxes[0].text.includes(
        "Workspace queue Position 2",
      ),
      "Queue label and position have a semantic text separator",
    );
    assert.ok(
      geometry.composerNoticeBoxes[0].height <= 54,
      "Settled workspace queue and actions fit a compact row: " +
        JSON.stringify(geometry.composerNoticeBoxes),
    );
  }
  await capture(page, name);
  return geometry;
}

async function costFooterCheck(page, viewport, theme, state, name) {
  await page.wait(
    "document.querySelector('[data-find-msg-id=assistant] button[aria-label=\"Copy assistant response\"]')",
  );
  const snap = await page.evaluate(`(() => {
    const copy=document.querySelector('[data-find-msg-id=assistant] button[aria-label="Copy assistant response"]');
    const footer=copy.parentElement.parentElement, b=footer.getBoundingClientRect(), c=copy.getBoundingClientRect();
    const usage=footer.querySelector('button[aria-label^="Show usage breakdown"]'), cost=usage?.querySelector('.tabular-nums'), t=footer.querySelector("time");
    const r=cost?.getBoundingClientRect(), u=usage?.getBoundingClientRect(), tr=t?.getBoundingClientRect();
    return {width:b.width,height:b.height,scrollWidth:footer.scrollWidth,footerRight:b.right,copyTop:c.top,usageTop:u?.top,timeTop:tr?.top,costRight:r?.right,costText:cost?.textContent,usageLabel:usage?.getAttribute('aria-label'),overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  assert.ok(
    !snap.overflow && snap.scrollWidth <= snap.width + 1,
    "Footer contained " + JSON.stringify(snap),
  );
  const expected =
    state === "cost-footer-tokens"
      ? "1,999,999 tok"
      : state === "cost-footer-large"
        ? "$1,234.56"
        : state === "cost-footer-zero"
          ? "$0"
          : state === "cost-footer-estimated"
            ? "$0.0030"
            : state === "cost-footer-no-breakdown"
              ? undefined
              : "$0.0123";
  equal(snap.costText, expected, "Exact cost/token text");
  if (
    state === "cost-footer-short" ||
    state === "cost-footer-today" ||
    state === "cost-footer-zero"
  )
    assert.ok(
      snap.height <= 32 && Math.abs(snap.copyTop - snap.usageTop) < 5,
      "Common usage remains a single compact row",
    );
  if (state === "cost-footer-estimated")
    assert.ok(
      snap.usageLabel.includes(
        "estimated base model cost before credit value adjustment",
      ),
    );
  if (state === "cost-footer-no-breakdown")
    assert.equal(snap.usageLabel, undefined);
  if (expected) {
    assert.ok(
      snap.costRight <= snap.footerRight + 1,
      "Whole value inside footer",
    );
    await activate(
      page,
      "document.querySelector('button[aria-label^=\"Show usage breakdown\"]')",
    );
    await bodyContains(page, "Turn Usage");
    await press(page, "Escape");
    await page.wait(
      "document.activeElement.getAttribute('aria-label')?.startsWith('Show usage breakdown')",
    );
  }
  await capture(page, name);
  return snap;
}
async function managedParityCheck(page, viewport, theme, state, name) {
  await page.wait(
    "document.querySelector('[data-nav-msg-id=user] .sable-user-card')",
  );
  const managed =
    state === "managed-parity-review" || state === "managed-parity-automation";
  const unprojected = state === "managed-parity-unprojected";
  const isolated =
    managed || unprojected || state === "managed-parity-readonly-github";
  const root = "[data-nav-msg-id=user]";
  const snap = await page.evaluate(`(() => {
    const root=document.querySelector('${root}'), bubble=root.querySelector('.sable-user-card');
    const followup=document.querySelector('[data-nav-msg-id=followup]');
    return {task:bubble.innerText, rootCopy:!!root.querySelector('button[aria-label="Copy message"]'), timestamp:root.querySelector('time')?.dateTime??null, followupActions:[...followup.querySelectorAll('button')].map(b=>b.getAttribute('aria-label')), rootActions:[...root.querySelectorAll('button')].map(b=>b.getAttribute('aria-label')), bubbleRole:bubble.getAttribute('role'), followupCopy:!!followup.querySelector('button[aria-label="Copy message"]'), forks:document.querySelectorAll('button[aria-label="Fork conversation from this response"]').length, assistantCopies:document.querySelectorAll('button[aria-label="Copy assistant response"]').length, overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  assert.equal(snap.overflow, false);
  assert.equal(snap.assistantCopies, 2);
  assert.equal(snap.followupCopy, true);
  assert.ok(
    snap.followupActions.includes("Rewind to here"),
    "Follow-up retains ordinary rewind action",
  );
  assert.equal(
    snap.timestamp,
    (managedParityBaseline && managed) || unprojected
      ? null
      : "2026-12-27T00:00:00.000Z",
    "Task's recorded timestamp is retained when safe copy actions are shown",
  );
  assert.ok(
    !snap.task.includes("taskType") &&
      !snap.task.includes("Fixture hidden review rules"),
  );
  if (managed && managedParityBaseline) {
    equal(snap.rootCopy, false, "Pre-fix managed task cannot copy");
    equal(snap.forks, 2, "Pre-fix impossible managed forks offered");
  } else if (unprojected) {
    equal(
      snap.rootCopy,
      false,
      "No new raw-copy action for unprojected managed root",
    );
    equal(
      snap.rootActions,
      [],
      "Missing task receipt does not unlock root mutation",
    );
    equal(snap.forks, 0, "Isolated fork unavailable without task projection");
  } else {
    equal(snap.rootCopy, true, "Visible task is copyable");
    equal(snap.forks, isolated ? 0 : 2, "Fork matches server policy");
    await activate(
      page,
      `document.querySelector('${root} button[aria-label="Copy message"]')`,
    );
    const copied = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='copy-user').at(-1)[1]",
    );
    equal(
      copied,
      {
        id: "user",
        text:
          state === "managed-parity-review"
            ? "Review pull request fixture/repo #12.\n\nCommit: aaaaaaa\n\nFocus: Check the change"
            : "Check the build",
      },
      "Copy projected text, never raw envelope",
    );
    if (managed)
      equal(
        snap.rootActions,
        ["Copy message"],
        "No edit/retry/rewind for immutable task",
      );
    else if (!isolated) {
      await activate(
        page,
        "document.querySelector('button[aria-label=\"Fork conversation from this response\"]')",
      );
      equal(
        await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='fork').at(-1)[1]",
        ),
        "assistant",
        "Ordinary fork callback works",
      );
    }
  }
  if (state === "managed-parity-review") {
    const body = await page.evaluate("document.body.innerText");
    assert.ok(body.includes("Verified review result."));
    assert.ok(!body.includes("Private terminal"));
    await activate(
      page,
      "document.querySelector('button[aria-label=\"Copy assistant response\"]')",
    );
    const copied = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='copy-assistant').at(-1)[1]",
    );
    assert.ok(
      copied.text.includes("Build result retained.") &&
        copied.text.includes("Verified review result.") &&
        !copied.text.includes("Private terminal"),
    );
  }
  await capture(page, name);
  return snap;
}

async function webSearchImageCheck(page, viewport, theme, state, name) {
  await page.wait(
    "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Load previews')",
  );
  assert.equal(
    page.syntheticImageRequests.length,
    0,
    "historical image results must not automatically contact publishers",
  );
  await page.evaluate(
    "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Load previews').click()",
  );
  await page.wait(
    "document.querySelector('img[alt=\"Synthetic A\"]')?.naturalWidth===320 && document.querySelector('img[alt=\"Synthetic B\"]')?.naturalWidth===320",
  );
  await page.wait(
    "document.querySelector('[aria-label=\"Web image results\"]')?.textContent.includes('Preview unavailable')",
  );
  const metrics = await page.evaluate(
    `(()=>{const g=document.querySelector('[aria-label="Web image results"]'),a=g.children[0].getBoundingClientRect(),b=g.children[1].getBoundingClientRect();return {twoColumns:a.top===b.top&&b.left>a.left,imgs:[...g.querySelectorAll('img')].map(i=>({src:i.getAttribute('src'),fit:getComputedStyle(i).objectFit,referrer:i.referrerPolicy,cors:i.crossOrigin,loading:i.loading})),links:[...g.querySelectorAll('a')].map(a=>a.getAttribute('href')),fallback:g.textContent.includes('Preview unavailable'),overflow:document.documentElement.scrollWidth>innerWidth,answer:document.body.textContent.includes('Here are the source images.')}})()`,
  );
  assert.equal(metrics.twoColumns, true);
  assert.equal(metrics.imgs.length, 2);
  assert.ok(
    metrics.imgs.every(
      (i) =>
        i.src.startsWith("https://images.example.com/") &&
        i.fit === "contain" &&
        i.referrer === "no-referrer" &&
        i.cors === "anonymous" &&
        i.loading === "lazy",
    ),
  );
  assert.deepEqual(metrics.links, [
    "https://publisher.example.com/page-a",
    "https://publisher.example.com/page-b",
    "https://publisher.example.com/page-c",
  ]);
  assert.equal(metrics.fallback, true);
  assert.equal(metrics.overflow, false);
  assert.equal(metrics.answer, true);
  assert.equal(page.syntheticImageRequests.length, 3);
  assert.ok(
    page.syntheticImageRequests.every(
      (r) =>
        !Object.keys(r.headers).some((k) =>
          ["referer", "cookie", "authorization"].includes(k.toLowerCase()),
        ),
    ),
  );
  await capture(page, name);
  return metrics;
}

async function transcriptCheck(page, viewport, theme, state, name) {
  await page.wait("document.querySelector('a[data-workspace-file]')");
  await delay(400);
  const metrics = await page.evaluate(`(() => {
    const host=document.querySelector('main'), bubble=document.querySelector('.sable-user-card');
    const row=document.querySelector('[data-find-msg-id=assistant]');
    const footer=row.querySelector('button[aria-label="Copy assistant response"]')?.parentElement.parentElement;
    const usage=row.querySelector('button[aria-label^="Show usage breakdown"]');
    const f=footer?.getBoundingClientRect(), u=usage?.getBoundingClientRect(), b=bubble.getBoundingClientRect();
    const cost=usage?.querySelector(".tabular-nums"), cr=cost?.getBoundingClientRect();
    const alert=row.querySelector('[role=alert]'), alertBody=alert?.lastElementChild;
    const range=alertBody?document.createRange():null;if(range)range.selectNodeContents(alertBody);
    const bounds=alert?.getBoundingClientRect();
    return {bodyOverflow:document.documentElement.scrollWidth>innerWidth,hostOverflow:host.scrollWidth>host.clientWidth,
      bubble:{width:b.width,height:b.height},footer:f?{width:f.width,scrollWidth:footer.scrollWidth}:null,
      usage:u?{left:u.left,right:u.right,footerRight:f.right,costRight:cr?.right,costText:cost?.textContent,label:usage.getAttribute("aria-label")}:null,
      notice:alert?{text:alertBody.textContent,allVisible:[...range.getClientRects()].every(r=>r.left>=bounds.left&&r.right<=bounds.right&&r.top>=bounds.top&&r.bottom<=bounds.bottom),width:alertBody.clientWidth,scrollWidth:alertBody.scrollWidth}:null,
      fakeButtons:row.querySelectorAll('.group[role=button][tabindex="0"]').length,
      markdown:row.querySelector('.sable-md').innerText.includes('Final result retained.'),
      userScroll:bubble.firstElementChild.scrollHeight>bubble.firstElementChild.clientHeight};
  })()`);
  if (state === "idle" || state === "readonly") {
    const bubble = "document.querySelector('.sable-user-card')";
    const scroll = `(${bubble}).firstElementChild`;
    const actions = `(${bubble}).nextElementSibling`;
    const nested = await page.evaluate(`(() => {
      const child=${scroll}; child.scrollIntoView({block:'start'}); child.scrollTop=0; child.focus();
      const active=document.activeElement===child;
      const defaultAllowed=child.dispatchEvent(new KeyboardEvent("keydown",{key:" ",bubbles:true,cancelable:true}));
      return {active,defaultAllowed,actionsActive:${state === "idle" ? `(${actions}).classList.contains("opacity-100")` : "false"}};
    })()`);
    metrics.userScrollFocus = nested;
    assert.ok(
      nested.active,
      "Long prompt scroll container can receive keyboard focus",
    );
    assert.ok(
      nested.defaultAllowed,
      "Nested Space must not be consumed by bubble: " + JSON.stringify(nested),
    );
    assert.equal(
      nested.actionsActive,
      false,
      "Scrolling does not toggle message actions",
    );
    for (const type of ["keyDown", "keyUp"])
      await page.send("Input.dispatchKeyEvent", {
        type,
        key: " ",
        code: "Space",
        windowsVirtualKeyCode: 32,
        nativeVirtualKeyCode: 32,
        ...(type === "keyDown" ? { text: " " } : {}),
      });
    await page.wait(`(${scroll}).scrollTop>0`);
    if (state === "readonly") {
      equal(
        await page.evaluate(`(${bubble}).getAttribute('role')`),
        null,
        "Read-only user bubble is not a button",
      );
      equal(
        await page.evaluate(`(${bubble}).getAttribute('tabindex')`),
        null,
        "No inert user bubble tab stop",
      );
    } else {
      await activate(page, bubble);
      assert.ok(
        await page.evaluate(`(${actions}).classList.contains('opacity-100')`),
        "Direct Enter opens message actions",
      );
      const point = await page.evaluate(
        `(() => {const el=${bubble};el.scrollIntoView({block:'center'});const b=el.getBoundingClientRect();return {x:b.left+10,y:b.top+22};})()`,
      );
      await page.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        clickCount: 1,
        ...point,
      });
      await page.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        button: "left",
        clickCount: 1,
        ...point,
      });
      await page.wait(`!(${actions}).classList.contains('opacity-100')`);
      await delay(100);
      assert.equal(
        await page.evaluate(`(${actions}).classList.contains('opacity-100')`),
        false,
        "Pointer bubble toggle closes actions once",
      );
    }
  }
  await page.evaluate(
    "document.querySelector('[data-find-msg-id=assistant]').scrollIntoView({block:'end'})",
  );
  await capture(page, name);
  const anchor = "document.querySelector('a[data-workspace-file]')";
  await activate(page, anchor);
  const point = await page.evaluate(
    `(() => {const a=${anchor};a.scrollIntoView({block:"center"});const b=a.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`,
  );
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    ...point,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    ...point,
  });
  metrics.fileCalls = await page.evaluate(
    "window.fixtureCalls.filter(c=>c[0]==='open-file')",
  );
  assert.equal(metrics.bodyOverflow, false, "No horizontal document overflow");
  assert.equal(
    metrics.hostOverflow,
    false,
    "No horizontal transcript overflow",
  );
  assert.ok(
    metrics.markdown && metrics.userScroll,
    "Long prompt and markdown retained",
  );
  if (state === "failed") {
    assert.ok(
      metrics.notice?.allVisible &&
        metrics.notice.scrollWidth <= metrics.notice.width + 1,
      "Full long error notice wraps inside its card",
    );
    assert.ok(
      metrics.notice.text.endsWith("f".repeat(180)),
      "Exact error text retained",
    );
  }
  if (["queued", "awaiting", "reconnect"].includes(state)) {
    await bodyContains(
      page,
      state === "queued"
        ? "Waiting for workspace"
        : state === "awaiting"
          ? "Waiting for you"
          : "Reconnecting",
    );
  }
  assert.equal(
    metrics.fileCalls.length,
    2,
    "Keyboard and pointer each open workspace link exactly once: " +
      JSON.stringify(metrics),
  );
  assert.equal(
    metrics.fakeButtons,
    0,
    "Assistant prose cannot be a fake button around real controls",
  );
  if (metrics.usage) {
    assert.ok(
      metrics.usage.right <= metrics.usage.footerRight + 1 &&
        metrics.usage.costRight <= metrics.usage.footerRight + 1,
      "Usage control and cost visible within footer: " +
        JSON.stringify(metrics),
    );
    assert.equal(metrics.usage.costText, "$0.0123");
    assert.ok(
      metrics.usage.label.includes(
        "An extremely long model name for gateway inference and deep reasoning",
      ),
    );
    await activate(
      page,
      "document.querySelector('button[aria-label^=\"Show usage breakdown\"]')",
    );
    await bodyContains(page, "Turn Usage");
    await press(page, "Escape");
    await page.wait(
      "document.activeElement.getAttribute('aria-label')?.startsWith('Show usage breakdown')",
    );
  }
  if (state === "idle") {
    const codeCopy = byText(".sable-md button", "Copy");
    await activate(page, codeCopy);
    await page.wait(
      "window.fixtureCalls.some(c=>c[0]==='clipboard'&&c[1].includes('longIdentifier'))",
    );
    await activate(page, "document.querySelector('button.sable-work-line')");
    await page.wait("document.querySelector('.sable-think button')");
    await activate(page, "document.querySelector('.sable-think button')");
    await page.wait(
      "document.querySelector('.sable-think-body')?.innerText.includes('Reasoning fixture line 19')",
    );
    const bash =
      "[...document.querySelectorAll('[role=button][aria-expanded]')].find(el=>el.textContent.startsWith('Bash'))";
    await activate(page, bash);
    await page.wait(
      "document.querySelector('.sable-term-out')?.innerText.includes('z'.repeat(200))",
    );
    const read =
      "[...document.querySelectorAll('[role=button][aria-expanded]')].find(el=>el.textContent.startsWith('Read'))";
    await page.wait(`(${read})?.querySelector('button')`);
    const file = `(${read}).querySelector('button')`;
    const prior = await page.evaluate(
      `(${read}).getAttribute('aria-expanded')`,
    );
    await activate(page, file);
    const opens = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='open-file')",
    );
    assert.equal(
      opens.length,
      3,
      "Read file chip keyboard callback once (without expanding parent)",
    );
    equal(
      await page.evaluate(`(${read}).getAttribute('aria-expanded')`),
      prior,
      "Read file action must not toggle tool output",
    );
    await page.evaluate(`(${file}).focus()`);
    for (const type of ["keyDown", "keyUp"])
      await page.send("Input.dispatchKeyEvent", {
        type,
        key: " ",
        code: "Space",
        windowsVirtualKeyCode: 32,
        nativeVirtualKeyCode: 32,
        ...(type === "keyDown" ? { text: " " } : {}),
      });
    await page.wait(
      "window.fixtureCalls.filter(c=>c[0]==='open-file').length===4",
    );
    equal(
      await page.evaluate(`(${read}).getAttribute('aria-expanded')`),
      prior,
      "Space activates file without expanding parent",
    );
    await activate(page, read);
    await page.wait(`(${read}).getAttribute('aria-expanded')==='true'`);
    await capture(page, name + "-expanded");
  }
  if (state !== "active") {
    await activate(
      page,
      "document.querySelector('[aria-label=\"Copy assistant response\"]')",
    );
    assert.equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='copy-assistant').length",
      ),
      1,
    );
  }
  return metrics;
}
async function headerRenameCheck(page, _viewport, _theme, _state, name) {
  const title = ".sable-topbar button.topbar-name";
  const input = 'input[aria-label="Session title"]';
  const field = `document.querySelector(${JSON.stringify(input)})`;
  const calls = () =>
    page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='header-rename').map(c=>c[1])",
    );
  await page.wait(`document.querySelector(${JSON.stringify(title)})`);
  await focus(page, title);
  await press(page, "Enter");
  await page.wait(field);
  await page.evaluate(`(${field}).select()`);
  await page.send("Input.insertText", { text: "新しいプロジェクト" });
  for (const composing of [true, false]) {
    for (const key of ["Enter", "Escape"]) {
      const defaultAllowed = await page.evaluate(
        `(${field}).dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},isComposing:${composing},keyCode:${composing ? 0 : 229},bubbles:true,cancelable:true}))`,
      );
      assert.equal(
        defaultAllowed,
        true,
        "IME candidate keys must keep native defaults",
      );
      await page.wait(field);
      assert.deepEqual(await calls(), [], "IME candidate keys cannot rename");
      equal(
        await page.evaluate(`(${field}).value`),
        "新しいプロジェクト",
        "IME keeps the draft",
      );
    }
  }
  await press(page, "Enter");
  await page.wait(`!document.querySelector(${JSON.stringify(input)})`);
  await page.wait(`document.activeElement.matches(${JSON.stringify(title)})`);
  assert.deepEqual(
    await calls(),
    ["新しいプロジェクト"],
    "Normal Enter commits exactly once",
  );
  // Native single-click/assistive activation, rather than a double-click.
  await page.evaluate(
    `document.querySelector(${JSON.stringify(title)}).click()`,
  );
  await page.wait(field);
  await page.evaluate(`(${field}).select()`);
  await page.send("Input.insertText", { text: "Discard this draft" });
  await press(page, "Escape");
  await page.wait(`document.activeElement.matches(${JSON.stringify(title)})`);
  assert.deepEqual(await calls(), ["新しいプロジェクト"]);
  assert.equal(
    await page.evaluate(
      `document.querySelector(${JSON.stringify(title)}).textContent`,
    ),
    "新しいプロジェクト",
  );
  // Blurring to another control saves without stealing its focus.
  await focus(page, title);
  await press(page, "Enter");
  await page.wait(field);
  await page.evaluate(`(${field}).select()`);
  await page.send("Input.insertText", { text: "Final title" });
  const workspace = '.sable-topbar [aria-label="Show workspace"]';
  await focus(page, workspace);
  await page.wait(`!document.querySelector(${JSON.stringify(input)})`);
  await page.wait(
    `document.activeElement.matches(${JSON.stringify(workspace)})`,
  );
  assert.deepEqual(await calls(), ["新しいプロジェクト", "Final title"]);
  await capture(page, name);
  return { renameCalls: await calls() };
}

async function workspaceHeaderCheck(page, viewport, _theme, _state, name) {
  const show = '.sable-topbar [aria-label="Show workspace"]';
  const hide = '.sable-topbar [aria-label="Hide workspace"]';
  await page.wait(`document.querySelector(${JSON.stringify(show)})`);
  const measure = (selector) =>
    page.evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)});
      const wrapper = button.parentElement;
      const rect = button.getBoundingClientRect(), outer = wrapper.getBoundingClientRect();
      return { button: rect.width, wrapper: outer.width, height: rect.height,
        visible: getComputedStyle(wrapper).visibility === "visible",
        inert: wrapper.inert, coarse: matchMedia("(pointer: coarse)").matches };
    })()`);
  const closed = await measure(show);
  equal(
    closed.wrapper,
    closed.button,
    "Workspace icon's actual target must not be clipped",
  );
  equal(
    closed.button,
    closed.coarse ? 36 : 28,
    "Preserve Sable pointer-specific button size",
  );
  await focus(page, show);
  await press(page, "Enter");
  await page.wait(`document.querySelector(${JSON.stringify(hide)})`);
  await delay(350);
  const opened = await measure(hide);
  if (viewport.width < 1024) {
    equal(
      opened.visible,
      true,
      "Workspace overlay retains visible header toggle",
    );
    equal(
      opened.inert,
      false,
      "Workspace overlay toggle is not inert at tablet widths",
    );
    equal(
      opened.wrapper,
      opened.button,
      "Opened touch target must not be clipped",
    );
    await focus(page, hide);
    await press(page, "Enter");
    await page.wait(`document.querySelector(${JSON.stringify(show)})`);
  } else {
    equal(opened.wrapper, 0, "Desktop rail owns close action");
    equal(
      await page.evaluate(
        `(() => {const button=document.querySelector(${JSON.stringify(hide)}); button.focus(); return document.activeElement === button;})()`,
      ),
      false,
      "Folded duplicate is not keyboard focusable",
    );
  }
  await capture(page, name);
  return { closed, opened };
}

async function offlineUsageCheck(page, viewport, _theme, state, name) {
  const hard = state === "offline-usage-hard";
  const gate = hard ? "hard" : "transient";
  const card = ".sable-cmp-card";
  const field = card + " textarea";
  await page.wait(
    `document.querySelector('main[data-fixture-gate="${gate}"]')`,
  );
  await bodyContains(page, "Offline");
  const measure = () =>
    page.evaluate(`(() => {
    const card = document.querySelector('.sable-cmp-card'), notices = [...document.querySelectorAll('[data-chat-notice]')].filter(e=>e.getBoundingClientRect().height>0).map(e=>({text:e.innerText,height:e.getBoundingClientRect().height}));
    const first = document.querySelector('[data-chat-notice]').getBoundingClientRect();
    return {notices, cardHeight:card.getBoundingClientRect().height, blockHeight:card.getBoundingClientRect().bottom-first.top, headerContext:document.querySelector('.topbar-actions-slot').children.length, overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  const before = await measure();
  await capture(page, name + "-offline");
  assert.equal(before.overflow, false);
  if (process.argv.includes("--offline-usage-baseline")) {
    assert.equal(before.notices.length, 2, "Reproduce redundant notices");
    return before;
  }
  if (hard) {
    assert.equal(
      before.notices.length,
      2,
      "Known account restriction remains visible",
    );
    await bodyContains(page, "Out of credit");
    assert.equal(
      await page.evaluate(
        "document.querySelector('.sable-cmp-card form').inert",
      ),
      true,
    );
    return before;
  }
  assert.equal(
    before.notices.length,
    1,
    "Only one notice when offline and usage is unverified",
  );
  assert.equal(before.headerContext, 0, "Context remains in model selector");
  assert.ok(
    !before.notices.some((n) => n.text.includes("Usage check unavailable")),
  );
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card textarea').disabled",
    ),
    false,
  );
  await focus(page, field);
  await page.send("Input.insertText", { text: " offline edit" });
  const draft = await page.evaluate(
    "document.querySelector('.sable-cmp-card textarea').value",
  );
  await press(page, "Enter");
  assert.equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>['send','queue','inbox'].includes(c[0])).length",
    ),
    0,
  );
  await focus(page, "[data-composer-model]");
  await press(page, "Enter");
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  await page.wait("document.querySelector(" + JSON.stringify(panel) + ")");
  await bodyContains(page, "Context");
  await press(page, "Escape");
  await page.wait("!document.querySelector(" + JSON.stringify(panel) + ")");
  await page.evaluate("window.fixtureComposerConnection(true)");
  await bodyContains(page, "Usage check unavailable");
  const reconnected = await measure();
  assert.equal(reconnected.notices.length, 1);
  assert.equal(reconnected.headerContext, 0);
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card textarea').value",
    ),
    draft,
  );
  await focus(page, field);
  await press(page, "Enter");
  assert.equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>['send','queue','inbox'].includes(c[0])).length",
    ),
    0,
    "Unverified account remains blocked after reconnect",
  );
  if (state.includes("busy")) {
    await page.wait(
      `document.querySelector('[aria-label="Stop response"]').disabled===false`,
    );
    await activate(
      page,
      `document.querySelector('[aria-label="Stop response"]')`,
    );
    await page.wait("window.fixtureCalls.some(c=>c[0]==='stop')");
  }
  await capture(page, name + "-reconnected");
  const requestCount = () =>
    page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='fetch'&&c[1]==='/api/models').length",
    );
  const initialRequests = await requestCount();
  await activate(page, byText("button", "Retry"));
  await page.wait("typeof window.fixtureReleaseUsage === 'function'");
  await bodyContains(page, "Checking…");
  await page.evaluate("window.fixtureComposerConnection(false)");
  await bodyContains(page, "Offline");
  assert.equal((await measure()).notices.length, 1);
  await page.evaluate("window.fixtureComposerConnection(true)");
  await bodyContains(page, "Checking…");
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card [data-chat-notice] button').getAttribute('aria-busy')",
    ),
    "true",
  );
  await page.evaluate(
    "document.querySelector('.sable-cmp-card [data-chat-notice] button').click()",
  );
  assert.equal(
    await requestCount(),
    initialRequests + 1,
    "Pending Retry survives offline/online and cannot duplicate",
  );
  await page.evaluate("window.fixtureReleaseUsage()");
  await bodyContains(page, "Usage check unavailable");
  await page.wait(
    "document.querySelector('.sable-cmp-card [data-chat-notice] button').getAttribute('aria-busy')==='false'",
  );
  return { before, reconnected };
}

async function usageCheckRepair(page, viewport, _theme, state, name) {
  const card = ".sable-cmp-card";
  const field = card + " textarea";
  await bodyContains(page, "Usage check unavailable");
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-topbar .topbar-actions-slot').children.length",
    ),
    0,
    "Temporary usage failure does not move Context to header",
  );
  assert.equal(
    await page.evaluate(
      "!!document.querySelector('.sable-topbar [aria-label=\"More chat options\"]')",
    ),
    false,
    "Normal header has no redundant Share menu",
  );
  assert.equal(
    await page.evaluate("document.querySelector('.sable-cmp-card form').inert"),
    false,
  );
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card textarea').disabled",
    ),
    false,
  );
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card textarea').placeholder",
    ),
    "",
  );
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card textarea').value",
    ),
    "Preserve draft",
  );
  assert.equal(
    await page.evaluate(
      "document.querySelector('[aria-label=\"Attach files\"]').disabled",
    ),
    false,
    "Local draft attachments remain available",
  );
  await focus(page, field);
  await page.send("Input.insertText", { text: " more" });
  const draft = await page.evaluate(
    "document.querySelector('.sable-cmp-card textarea').value",
  );
  await press(page, "Enter");
  assert.equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>['send','queue','inbox','upgrade'].includes(c[0])).length",
    ),
    0,
  );
  assert.ok(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card [data-chat-notice]').getBoundingClientRect().height <= 40",
    ),
    "Short transient status row",
  );
  if (state.includes("busy")) {
    await capture(page, name + "-active");
    await activate(
      page,
      "document.querySelector('[aria-label=\"Stop response\"]')",
    );
    await page.wait("window.fixtureCalls.some(c=>c[0]==='stop')");
  }
  await page.wait(
    "document.querySelector('[aria-label=\"Send message\"]').disabled",
  );
  const trigger = "[data-composer-model]";
  await focus(page, trigger);
  await press(page, "Enter");
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  await page.wait("document.querySelector(" + JSON.stringify(panel) + ")");
  await bodyContains(page, "Context");
  await press(page, "Escape");
  await page.wait("!document.querySelector(" + JSON.stringify(panel) + ")");
  assert.equal(
    await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
    true,
  );
  await capture(page, name);
  const requestCount = () =>
    page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='fetch'&&c[1]==='/api/models').length",
    );
  const initialRequests = await requestCount();
  await focus(page, ".sable-cmp-card [data-chat-notice] button");
  await press(page, "Enter");
  await page.wait("typeof window.fixtureReleaseUsage === 'function'");
  await bodyContains(page, "Checking…");
  await page.wait(
    "document.querySelector('.sable-cmp-card [data-chat-notice] button').getAttribute('aria-disabled') === 'true'",
  );
  equal(
    await page.evaluate(
      "document.activeElement === document.querySelector('.sable-cmp-card [data-chat-notice] button')",
    ),
    true,
    "Keyboard focus retained while checking",
  );
  assert.ok(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card [data-chat-notice]').getBoundingClientRect().height <= 40 && document.documentElement.scrollWidth <= innerWidth",
    ),
    "Pending status remains compact",
  );
  await press(page, "Enter");
  await page.evaluate(
    "document.querySelector('.sable-cmp-card [data-chat-notice] button').click()",
  );
  equal(
    await requestCount(),
    initialRequests + 1,
    "One in-flight status check",
  );
  await page.evaluate("window.fixtureReleaseUsage()");
  await page.wait(
    "document.querySelector('.sable-cmp-card [data-chat-notice] button').getAttribute('aria-disabled') === 'false'",
  );
  await bodyContains(page, "Usage check unavailable");
  equal(
    await requestCount(),
    initialRequests + 1,
    "No extra manual request after failure",
  );
  await activate(page, byText("button", "Retry"));
  await page.wait("typeof window.fixtureReleaseUsage === 'function'");
  await page.evaluate("window.fixtureReleaseUsage()");
  await page.wait(
    "!document.body.innerText.includes('Usage check unavailable')",
  );
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card textarea').value",
    ),
    draft,
    "Draft retained after successful Retry",
  );
  await focus(page, field);
  await press(page, "Enter");
  await page.wait("window.fixtureCalls.some(c=>c[0]==='send')");
  return { draft, recovered: true };
}
async function shareRepair(page, viewport, _theme, _state, name) {
  if (viewport.mobile) {
    await activate(
      page,
      "document.querySelector('[data-slot=sidebar-trigger]')",
    );
    await page.wait(
      "document.querySelector('[data-slot=sidebar][data-mobile=true]')",
    );
  }
  await page.wait("document.querySelector('.side-row-action')");
  assert.equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='share-request').length",
    ),
    0,
  );
  await activate(page, "document.querySelector('.side-row-action')");
  await bodyContains(page, "Rename chat");
  await activate(page, byText("[role=menuitem]", "Share chat"));
  await bodyContains(page, "Couldn't check the share link.");
  assert.equal(
    await page.evaluate(
      "!![...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Create share link')",
    ),
    false,
    "Unknown share status cannot present create action",
  );
  await activate(page, byText("button", "Retry"));
  await bodyContains(page, "Create share link");
  await activate(page, byText("button", "Create share link"));
  await bodyContains(page, "/shared/fixture-share");
  await activate(page, byText("button", "Copy link"));
  await page.wait("window.fixtureCalls.some(c=>c[0]==='clipboard')");
  await capture(page, name);
  await activate(page, byText("button", "Revoke link"));
  await bodyContains(page, "Create share link");
  await press(page, "Escape");
  await page.wait("!document.querySelector('[data-slot=dialog-content]')");
  await page.wait("document.activeElement.matches('.side-row-action')");
  if (viewport.mobile)
    assert.equal(
      await page.evaluate(
        "!!document.querySelector('[data-slot=sidebar][data-mobile=true]')",
      ),
      true,
      "Share dismissal keeps sidebar open",
    );
  const requests = await page.evaluate(
    "window.fixtureCalls.filter(c=>c[0]==='share-request').map(c=>c[1])",
  );
  assert.deepEqual(
    requests.map((r) => r.method),
    ["GET", "GET", "POST", "DELETE"],
  );
  assert.equal(
    requests.every(
      (r) =>
        r.path ===
        "/api/sessions/fixture-session/chats/fixture-older-chat/share",
    ),
    true,
    "Exact old active chat, not latest",
  );
  assert.equal(
    await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
    true,
  );
  return { requests };
}

async function sidebarRowCheck(page, viewport, theme, state, name) {
  const row = "document.querySelector('.side-row-open')";
  await page.wait(row);
  const metrics = await page.evaluate(
    `(() => {const r=document.querySelector('.side-row-open').getBoundingClientRect(),a=document.querySelector('.side-row-action').getBoundingClientRect();return {rowHeight:r.height,actionWidth:a.width,actionHeight:a.height,inside:a.right<=innerWidth,overflow:document.documentElement.scrollWidth>innerWidth};})()`,
  );
  await capture(page, name);
  await activate(page, row);
  assert.equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='session-open').length",
    ),
    1,
  );
  await activate(page, "document.querySelector('.side-row-action')");
  await activate(page, byText("[role=menuitem]", "Rename chat"));
  await page.wait("document.querySelector('input[aria-label=\"Chat title\"]')");
  const input = "document.querySelector('input[aria-label=\"Chat title\"]')";
  await page.evaluate(`(${input}).focus();(${input}).select()`);
  await page.send("Input.insertText", { text: "Updated fixture title" });
  await page.wait(`(${input}).value==='Updated fixture title'`);
  // Synthetic composing Enter as browsers dispatch it while confirming IME.
  metrics.imeDefault = await page.evaluate(
    `(${input}).dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))`,
  );
  await delay(200);
  metrics.renameCalls = await page.evaluate(
    "window.fixtureCalls.filter(c=>c[0]==='rename')",
  );
  for (const key of ["Enter", "Escape"]) {
    const result = await page.evaluate(
      `(${input}).dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},isComposing:false,keyCode:229,bubbles:true,cancelable:true}))`,
    );
    assert.equal(result, true, "IME boundary keyCode229 ignored");
    await page.wait(input);
  }
  assert.equal(
    metrics.imeDefault,
    true,
    "Composing key not consumed: " + JSON.stringify(metrics),
  );
  assert.equal(
    metrics.renameCalls.length,
    0,
    "IME confirmation must not rename",
  );
  assert.ok(await page.evaluate(`Boolean(${input})`), "Rename remains open");
  await press(page, "Enter");
  await page.wait(
    "!document.querySelector('input[aria-label=\"Chat title\"]')",
  );
  assert.equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='rename').length",
    ),
    1,
    "Normal Enter renames exactly once",
  );
  return metrics;
}

async function upgradeQuoteCheck(page, viewport, _theme, state, name) {
  const dialog = "'[role=dialog][data-slot=dialog-content]'";
  const selector = `document.querySelector(${dialog})`;
  await page.wait(
    "window.fixtureCalls.some(c=>c[1]==='/api/projects/fixture-project/sandbox-size')",
  );
  await page.evaluate(
    "document.querySelector('[aria-label^=\"Compute spec:\"]').click()",
  );
  const choice =
    "[...document.querySelectorAll('[data-slot=popover-content] button')].find(b=>b.textContent.includes('2 vCPU · 8 GB'))";
  await page.wait(choice);
  await page.evaluate(`(${choice}).click()`);
  const weekly = state === "ngn" ? "₦10,800" : "$8.00";
  const monthly = state === "ngn" ? "₦33,500" : "$25.00";
  const choosePass = `[...${selector}?.querySelectorAll('button') ?? []].find(b=>b.textContent.includes('Choose Scale'))`;
  await page.wait(
    `(${choosePass})?.textContent.includes(${JSON.stringify(weekly)})`,
  );
  await delay(250);
  const metrics = await page.evaluate(
    `(()=>{const d=${selector};const r=d.getBoundingClientRect();return {height:r.height,width:r.width,top:r.top,bottom:r.bottom,detail:d.querySelector('[data-slot=dialog-description]').textContent,body:d.textContent}})()`,
  );
  console.log("upgrade metrics", JSON.stringify(metrics));
  await capture(page, name);
  assert.ok(
    metrics.top >= 0 && metrics.bottom <= viewport.height + 1,
    "Dialog fits viewport",
  );
  assert.ok(
    !metrics.detail.includes("$8/wk") && !metrics.detail.includes("$25/mo"),
    "Restriction copy must not contain duplicate USD pricing",
  );
  assert.ok(
    metrics.detail.includes("2 vCPU · 8 GB") &&
      metrics.detail.includes("4 vCPU · 16 GB") &&
      metrics.detail.includes("Scale"),
    "Sizing restriction remains clear",
  );
  for (const term of [
    "No automatic renewal",
    "unused pass credit",
    "Extra Credits are kept",
  ])
    assert.ok(metrics.body.includes(term), term);
  await page.evaluate(
    `[...${selector}.querySelectorAll('button')].find(b=>b.textContent.trim()==='1 month').click()`,
  );
  await page.wait(
    `(${choosePass})?.textContent.includes(${JSON.stringify(monthly)})`,
  );
  equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='size-request'&&c[1]!=='GET').length",
    ),
    0,
    "Plan restriction must not attempt a workspace-size mutation",
  );
  await page.evaluate(`(${choosePass}).click()`);
  await page.wait(
    "window.fixtureCalls.some(c=>c[0]==='choose-pass'&&c[1]==='scale_monthly')",
  );
  return metrics;
}

async function creditNoticeQuoteFreshnessCheck(
  page,
  viewport,
  _theme,
  _state,
  name,
) {
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  const host = "document.querySelector(" + JSON.stringify(panel) + ")";
  const composerHeight = await page.evaluate(
    "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
  );
  await focus(page, "[data-composer-model]");
  await press(page, "Enter");
  const usage =
    "[..." +
    host +
    '.querySelectorAll("button")].find(b=>b.textContent.trim()==="View usage")';
  await page.wait(usage);
  await page.evaluate("(" + usage + ").click()");
  await page.wait(host + '.textContent.includes("Remaining $3.20 credit")');
  await page.evaluate('window.fixtureSetBillingMode("error",true)');
  await page.wait(host + '.textContent.includes("Usage unavailable")');
  assert.equal(
    await page.evaluate(
      host + '.textContent.includes("Remaining $3.20 credit")',
    ),
    false,
  );
  const retry =
    "[..." +
    host +
    '.querySelectorAll("button")].find(b=>b.textContent.trim()==="Retry")';
  await page.wait(retry);
  await page.evaluate('window.fixtureSetBillingMode("recovered",false)');
  await page.evaluate("(" + retry + ").click()");
  await page.wait(host + '.textContent.includes("$2.21")');
  if (process.argv.includes("--quote-freshness-baseline")) {
    await page.wait(host + '.textContent.includes("Remaining $3.20 credit")');
    return { staleQuoteDespiteVerifiedBilling: true };
  }
  assert.equal(
    await page.evaluate(
      host + '.textContent.includes("Remaining $3.20 credit")',
    ),
    false,
    "old model balance concealed while new billing receipt differs",
  );
  assert.equal(
    await page.evaluate(host + '.textContent.includes("model value")'),
    true,
    "same-plan verified rate retained",
  );
  await page.evaluate(
    "window.fixtureCreditBalance(120);window.fixtureRefreshModelCredit()",
  );
  await page.wait(host + '.textContent.includes("Remaining $1.20 credit")');
  await page.evaluate('window.fixtureSetBillingMode("newPlan",true)');
  await page.wait("!" + host + '.textContent.includes("model value")');
  assert.equal(
    await page.evaluate(
      host + '.textContent.includes("Remaining $1.20 credit")',
    ),
    false,
    "plan mismatch conceals prior rate and balance",
  );
  await page.evaluate('window.fixtureSetBillingMode("error",true)');
  await page.wait(host + '.textContent.includes("Usage unavailable")');
  assert.equal(
    await page.evaluate(host + '.textContent.includes("model value")'),
    false,
    "failed refresh cannot resurrect a known stale plan rate",
  );
  assert.equal(
    await page.evaluate(
      host + '.textContent.includes("Remaining $1.20 credit")',
    ),
    false,
    "retained receipt cannot authorize the balance quote",
  );
  await page.evaluate('window.fixtureSetBillingMode("recovered",true)');
  await page.wait(host + '.textContent.includes("Remaining $1.20 credit")');
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
    ),
    composerHeight,
  );
  await capture(page, name + "-matching");
  return { composerHeight, matchedQuoteOnly: true };
}

async function creditNoticeUsageRetryCheck(
  page,
  viewport,
  _theme,
  _state,
  name,
) {
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  const host = "document.querySelector(" + JSON.stringify(panel) + ")";
  const composerHeight = await page.evaluate(
    "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
  );
  await focus(page, "[data-composer-model]");
  await press(page, "Enter");
  const usage =
    "[..." +
    host +
    '.querySelectorAll("button")].find(b=>b.textContent.trim()==="View usage")';
  await page.wait(usage);
  await page.evaluate("(" + usage + ").click()");
  await page.wait(host + '.textContent.includes("$1.23")');
  await page.wait(host + '.textContent.includes("Remaining $3.20 credit")');
  await page.evaluate('window.fixtureSetBillingMode("error",true)');
  if (process.argv.includes("--usage-retry-baseline")) {
    assert.equal(
      await page.evaluate(host + '.textContent.includes("$1.23")'),
      true,
      "baseline presents stale usage as current",
    );
    assert.equal(
      await page.evaluate(host + '.textContent.includes("Retry")'),
      false,
      "baseline no retry",
    );
    return { staleCurrentUsage: true };
  }
  await page.wait(host + '.textContent.includes("Usage unavailable")');
  assert.equal(
    await page.evaluate(host + '.textContent.includes("$1.23")'),
    false,
    "unverified amounts hidden",
  );
  assert.equal(
    await page.evaluate(
      host + '.textContent.includes("Remaining $3.20 credit")',
    ),
    false,
    "independent model balance must not masquerade as verified current usage",
  );
  assert.ok(
    await page.evaluate(host + '.textContent.includes("model value")'),
    "verified model rate remains visible",
  );
  const retry =
    "[..." +
    host +
    '.querySelectorAll("button")].find(b=>b.textContent.trim()==="Retry")';
  await page.wait(retry);
  await page.evaluate('window.fixtureSetBillingMode("recovered",false)');
  await page.evaluate("(" + retry + ").click()");
  await page.wait(host + '.textContent.includes("$2.21")');
  await page.wait(host + '.textContent.includes("Remaining $3.20 credit")');
  assert.equal(
    await page.evaluate(host + '.textContent.includes("Usage unavailable")'),
    false,
  );
  await page.evaluate('window.fixtureSetBillingMode("wrongAccount",true)');
  await page.wait(host + '.textContent.includes("Usage unavailable")');
  assert.equal(
    await page.evaluate(host + '.textContent.includes("$2.21")'),
    false,
    "receipt mismatch hidden",
  );
  assert.equal(
    await page.evaluate(
      host + '.textContent.includes("Remaining $3.20 credit")',
    ),
    false,
    "mismatched receipt cannot show a model balance quote",
  );
  assert.equal(
    await page.evaluate(host + '.textContent.includes("No pacing limits")'),
    false,
    "no false unlimited statement",
  );
  await page.evaluate('window.fixtureSetBillingMode("recovered",false)');
  const authCalls =
    "window.fixtureCalls.filter(c=>c[0]==='fetch'&&c[1]==='/api/auth/info').length";
  const beforeAuth = await page.evaluate(authCalls);
  await page.evaluate(
    "(()=>{const button=" + retry + ";button.click();button.click()})()",
  );
  await page.wait(
    "[..." +
      host +
      '.querySelectorAll("button")].some(b=>b.disabled&&b.textContent.trim()==="Retrying…")',
  );
  await page.wait(host + '.textContent.includes("$2.21")');
  assert.equal(
    await page.evaluate(authCalls),
    beforeAuth + 1,
    "double-click cannot duplicate auth re-verification",
  );
  assert.ok(
    await page.evaluate(
      "(()=>{const panel=" +
        host +
        ";return panel.scrollWidth<=panel.clientWidth+1})()",
    ),
    "usage panel stays within its available width",
  );
  assert.equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
    ),
    composerHeight,
  );
  await capture(page, name + "-recovered");
  return { composerHeight, verifiedRecovery: true };
}

async function creditNoticeAuthCheck(page, viewport, _theme, _state, name) {
  const trigger = "[data-composer-model]";
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  const toast = "[data-sonner-toast]";
  const quote = "Remaining $3.20 credit → up to $1.60 model-price usage";
  const toastShowsQuote = `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes(${JSON.stringify(quote)}))`;
  const queryPanel = `document.querySelector(${JSON.stringify(panel)})`;
  const panelShowsQuote = `${queryPanel}.textContent.includes(${JSON.stringify(quote)})`;
  const open = async () => {
    await focus(page, trigger);
    await press(page, "Enter");
    await page.wait(`${queryPanel}?.querySelector('[cmdk-list]')`);
  };
  const close = async () => {
    await press(page, "Escape");
    await page.wait(`!${queryPanel}`);
    await page.wait(
      viewport.mobile
        ? "document.activeElement.matches('[data-composer-model]')"
        : "document.activeElement.matches('.sable-cmp-card textarea')",
    );
  };
  const initialHeight = await page.evaluate(
    "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
  );
  await open();
  const option = `[...document.querySelectorAll(${JSON.stringify(panel + " [role=option]")})].find(el=>el.textContent.includes("Fixture B"))`;
  await page.wait(option);
  await page.evaluate(`(${option}).click()`);
  await page.wait(`!${queryPanel}`);
  await page.wait(toastShowsQuote);
  await page.evaluate("window.fixtureSetAuthError(true)");
  await delay(300);
  const staleToast = await page.evaluate(toastShowsQuote);
  await open();
  const usage = `[...document.querySelectorAll(${JSON.stringify(panel + " button")})].find(b=>b.textContent.trim()==="View usage")`;
  await page.wait(usage);
  await page.evaluate(`(${usage}).click()`);
  await page.wait(`${queryPanel}.textContent.includes("Usage")`);
  await delay(250);
  const staleDetails = await page.evaluate(panelShowsQuote);
  await capture(page, name + "-auth-error");
  if (process.argv.includes("--credit-auth-baseline")) {
    assert.equal(
      staleToast,
      true,
      "Reproduce unverified account's lingering toast",
    );
    assert.equal(
      staleDetails,
      true,
      "Reproduce unverified account's stale credit quote",
    );
    return { staleToast, staleDetails, initialHeight };
  }
  assert.equal(
    staleToast,
    false,
    "Unverified auth must dismiss the previous credit toast",
  );
  assert.equal(
    staleDetails,
    false,
    "Unverified auth must not show a credit quote",
  );
  await page.wait(`${queryPanel}.textContent.includes("Usage unavailable")`);
  assert.equal(
    await page.evaluate(
      `${queryPanel}.textContent.includes("No pacing limits")`,
    ),
    false,
    "Unverified usage cannot imply unlimited pacing",
  );
  await page.evaluate("window.fixtureSetAuthError(false)");
  await page.wait(panelShowsQuote);
  await page.wait(
    `${queryPanel}.textContent.includes("No pacing limits on Builder")`,
  );
  assert.equal(
    await page.evaluate(toastShowsQuote),
    false,
    "Returning to same verified account/rate must not re-toast",
  );
  await close();
  await open();
  await bodyContains(page, "Context");
  await close();
  equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
    ),
    initialHeight,
    "Verification must not resize composer",
  );
  equal(
    await page.evaluate("window.fixtureCalls.filter(c=>c[0]==='send').length"),
    0,
  );
  return { staleToast, staleDetails, initialHeight };
}

async function creditNoticeCheck(page, viewport, _theme, state, name) {
  const trigger = "[data-composer-model]";
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  const toast = "[data-sonner-toast]";
  const open = async () => {
    await focus(page, trigger);
    await press(page, "Enter");
    await page.wait(
      `document.querySelector(${JSON.stringify(panel + " [cmdk-list]")})`,
    );
  };
  const waitReturnFocus = async () => {
    await page.wait(
      viewport.mobile
        ? "document.activeElement.matches('[data-composer-model]')"
        : "document.activeElement.matches('.sable-cmp-card textarea')",
    );
  };
  const close = async () => {
    await press(page, "Escape");
    await page.wait(`!document.querySelector(${JSON.stringify(panel)})`);
    await waitReturnFocus();
  };
  const select = async (label) => {
    await open();
    const option = `[...document.querySelectorAll(${JSON.stringify(panel + " [role=option]")})].find(el=>el.textContent.includes(${JSON.stringify(label)}))`;
    await page.wait(option);
    await page.evaluate(`(${option}).click()`);
    if (state === "credit-notice-effort" && label === "Fixture B") {
      const effort = `[...document.querySelectorAll(${JSON.stringify(panel + " button")})].find(el=>el.textContent.trim()==="High")`;
      await page.wait(effort);
      // Opening the effort submenu is not yet a committed model selection.
      assert.ok(
        !(await page.evaluate(
          `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("0.5× model value"))`,
        )),
      );
      await page.evaluate(`(${effort}).click()`);
    }
    await page.wait(`!document.querySelector(${JSON.stringify(panel)})`);
    await page.wait(
      `document.querySelector(${JSON.stringify(trigger)}).getAttribute("aria-label").includes(${JSON.stringify(label)})`,
    );
    await waitReturnFocus();
  };
  // No inference or account/credit request on selection toast. Model details
  // subsequently cross-check their independently verified billing receipt.
  const initialHeight = await page.evaluate(
    "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
  );
  assert.equal(
    await page.evaluate(
      `document.querySelectorAll(${JSON.stringify(toast)}).length`,
    ),
    0,
    "Initial standard model does not interrupt hydration",
  );
  await select("Fixture B");
  await page.wait(
    `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("0.5× model value") && t.textContent.includes("Remaining $3.20 credit → up to $1.60 model-price usage"))`,
  );
  await delay(400);
  const position = await page.evaluate(
    `(()=>{const e=document.querySelector(${JSON.stringify(toast)}),b=e.getBoundingClientRect();return {top:b.top,bottom:b.bottom,left:b.left,right:b.right,width:innerWidth,height:innerHeight}})()`,
  );
  assert.ok(
    position.top >= -1 &&
      position.left >= -1 &&
      position.right <= position.width + 1 &&
      position.bottom <= position.height + 1,
    JSON.stringify(position),
  );
  equal(
    await page.evaluate(
      "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
    ),
    initialHeight,
    "Toast must not alter composer height",
  );
  await capture(page, name + "-first");

  const openUsage = async () => {
    await open();
    const usage = `[...document.querySelectorAll(${JSON.stringify(panel + " button")})].find(b=>b.textContent.trim()==="View usage")`;
    await page.wait(usage);
    await page.evaluate(`(${usage}).click()`);
    await page.wait(
      `document.querySelector(${JSON.stringify(panel)}).textContent.includes("Usage")`,
    );
  };
  const expectCurrentDetails = async (text) => {
    // The two independent receipts need not refresh together. Explicitly
    // verify fixture billing before demanding a current dollar estimate.
    await page.evaluate("window.fixtureRefreshBillingCredit()");
    await page.wait(
      `document.querySelector(${JSON.stringify(panel)}).textContent.includes(${JSON.stringify(text)})`,
    );
    assert.ok(
      !(await page.evaluate(
        `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes(${JSON.stringify(text)}))`,
      )),
      "A balance change alone must not re-toast",
    );
  };
  await page.evaluate("window.fixtureCreditBalance(200)");
  await openUsage();
  await expectCurrentDetails(
    "Remaining $2.00 credit → up to $1.00 model-price usage",
  );
  await capture(page, name + "-details");
  await close();
  await select("Fixture A");
  await page.wait(
    `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("1× model value") && t.textContent.includes("Remaining $2.00 credit → up to $2.00 model-price usage"))`,
  );
  await select("Fixture B");
  assert.ok(
    !(await page.evaluate(
      `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("0.5× model value"))`,
    )),
    "Returning to already-notified model must not duplicate notice",
  );
  await page.evaluate(
    "window.fixtureCreditBalance(1700);window.fixtureCreditMultiplier(0.6)",
  );
  await open();
  await close();
  await page.wait(
    `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("0.6× model value") && t.textContent.includes("Remaining $17.00 credit → up to $10.20 model-price usage"))`,
  );
  await page.evaluate("window.fixtureCreditBalance(0)");
  await openUsage();
  await expectCurrentDetails(
    "Remaining $0.00 credit → up to $0.00 model-price usage",
  );
  await close();

  // A mismatched account or unavailable snapshot cannot show a balance quote.
  await page.evaluate(
    'window.fixtureCreditBalance(999);window.fixtureCreditAccount("another-account")',
  );
  await openUsage();
  await delay(300);
  assert.ok(
    !(await page.evaluate(
      `document.querySelector(${JSON.stringify(panel)}).textContent.includes("model-price usage")`,
    )),
    "Cross-account quote must stay hidden",
  );
  await close();
  await page.evaluate(
    'window.fixtureCreditAccount("fixture-credit-owner");window.fixtureCreditBalance(null)',
  );
  await openUsage();
  await delay(300);
  assert.ok(
    !(await page.evaluate(
      `document.querySelector(${JSON.stringify(panel)}).textContent.includes("model-price usage")`,
    )),
    "Unavailable quote must stay hidden",
  );
  await close();
  // Renew the quote with the requested 3× example. Auth changes while a
  // visible toast is active must dismiss the prior principal's notice.
  await page.evaluate(
    "window.fixtureCreditBalance(320);window.fixtureCreditMultiplier(3)",
  );
  await open();
  await close();
  await page.wait(
    `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("3× model value") && t.textContent.includes("Remaining $3.20 credit → up to $9.60 model-price usage"))`,
  );
  await page.evaluate('window.fixtureSwitchAuthAccount("second-credit-owner")');
  await page.wait(
    `![...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("Remaining $3.20 credit"))`,
    2000,
  );
  await page.evaluate(
    'window.fixtureCreditAccount("second-credit-owner");window.fixtureCreditBalance(570)',
  );
  await open();
  await close();
  await page.wait(
    `[...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("Remaining $5.70 credit → up to $17.10 model-price usage"))`,
  );
  await page.evaluate("window.fixtureSwitchAuthAccount(null)");
  await page.wait(
    `![...document.querySelectorAll(${JSON.stringify(toast)})].some(t=>t.textContent.includes("Remaining $5.70 credit"))`,
    2000,
  );
  equal(
    await page.evaluate("window.fixtureCalls.filter(c=>c[0]==='send').length"),
    0,
    "No inference or automatic send",
  );
  equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='fetch' && c[1]==='/api/billing/plans').length",
    ),
    0,
    "No extra pricing endpoint traffic",
  );
  return { initialHeight, position };
}

async function contextSwitchCheck(page, viewport, theme, state, name) {
  const trigger = "[data-composer-model]";
  const panel = viewport.mobile
    ? "[data-slot=drawer-content]"
    : "[data-slot=popover-content]";
  const row = panel + ' button[aria-label^="Context"]';
  const open = async () => {
    await focus(page, trigger);
    await press(page, "Enter");
    await page.wait(`document.querySelector(${JSON.stringify(row)})`);
  };
  const label = async () =>
    page.evaluate(
      `document.querySelector(${JSON.stringify(row)}).getAttribute('aria-label')`,
    );
  const detail = async () => {
    await focus(page, row);
    await press(page, "Enter");
    await page.wait(
      "document.querySelector('[aria-label=\"Back to model selection\"]')",
    );
    return page.evaluate(
      `document.querySelector(${JSON.stringify(panel)}).innerText`,
    );
  };
  const waitReturnFocus = async () => {
    // Desktop restores the textarea on the next animation frame; do not
    // race that intentional focus handoff by reopening the selector early.
    if (!viewport.mobile)
      await page.wait(
        "document.activeElement.matches('.sable-cmp-card textarea')",
      );
    else
      await page.wait(
        "document.activeElement.matches('[data-composer-model]')",
      );
  };
  const dismiss = async () => {
    await press(page, "Escape");
    await page.wait(`!document.querySelector(${JSON.stringify(panel)})`);
    await waitReturnFocus();
  };
  const select = async (model) => {
    await open();
    const option = `[...document.querySelectorAll(${JSON.stringify(panel + " [role=option]")})].find(el=>el.innerText.includes(${JSON.stringify(model)}))`;
    await page.wait(option);
    await page.evaluate(`(${option}).click()`);
    await page.wait(`!document.querySelector(${JSON.stringify(panel)})`);
    await page.wait(
      `document.querySelector('[data-composer-model]').getAttribute('aria-label').includes(${JSON.stringify(model)})`,
    );
    await waitReturnFocus();
  };
  const initial = await page.evaluate(
    "document.querySelector('.sable-cmp-card')?.getBoundingClientRect().height",
  );
  await open();
  const a = await label();
  assert.ok(a.includes("11% used") && !a.includes("estimated"), a);
  await dismiss();
  await select("Fixture B");
  await open();
  const switched = await label();
  const details = await detail();
  await capture(page, name + "-before-b-receipt");
  assert.ok(
    switched.includes("estimated") && switched.includes("86%"),
    "Cross-model percentage must be labeled estimate: " + switched,
  );
  assert.ok(details.includes("Last measured on Fixture A"), details);
  await dismiss();
  if (!viewport.mobile) {
    const header = await page.evaluate(
      "document.querySelector('[data-composer-context]').getAttribute('aria-label')",
    );
    assert.ok(header.includes("estimated") && header.includes("86%"), header);
    await activate(page, "document.querySelector('[data-composer-context]')");
    await bodyContains(page, "Last measured on Fixture A");
    await capture(page, name + "-workspace-context");
  }
  await select("Fixture A");
  await open();
  const returned = await label();
  assert.ok(
    returned.includes("11% used") && !returned.includes("estimated"),
    returned,
  );
  await dismiss();
  await select("Fixture B");
  await page.evaluate("window.fixtureReceiptB()");
  await open();
  const measured = await label();
  assert.ok(
    measured.includes("40% used") && !measured.includes("estimated"),
    measured,
  );
  await capture(page, name + "-b-receipt");
  await dismiss();
  await page.evaluate("window.fixtureZeroB()");
  await open();
  equal(
    await label(),
    measured,
    "Trailing zero B receipt preserves B measurement",
  );
  await dismiss();
  await select("Fixture A");
  await open();
  const after = await label();
  assert.ok(after.includes("estimated") && after.includes("5%"), after);
  const afterDetail = await detail();
  assert.ok(afterDetail.includes("Last measured on Fixture B"), afterDetail);
  await dismiss();
  await select("Auto");
  await open();
  const autoKnown = await label();
  assert.ok(
    autoKnown.includes("estimated 40%") && autoKnown.includes("128"),
    autoKnown,
  );
  const autoDetail = await detail();
  assert.ok(
    autoDetail.includes("Last measured on Fixture B") &&
      autoDetail.includes("Auto may route"),
    autoDetail,
  );
  await capture(page, name + "-auto-known");
  await dismiss();
  await page.evaluate("window.fixtureReceiptUnknown()");
  await open();
  const autoUnknown = await label();
  equal(autoUnknown, "Context window unavailable");
  const autoUnknownDetail = await detail();
  assert.ok(
    autoUnknownDetail.includes("Context window unavailable") &&
      autoUnknownDetail.includes("40.0k") &&
      autoUnknownDetail.includes("fixture-unlisted"),
    autoUnknownDetail,
  );
  await capture(page, name + "-auto-unknown");
  await dismiss();
  if (!viewport.mobile) {
    equal(
      await page.evaluate(
        "document.querySelector('[data-composer-context]').getAttribute('aria-label')",
      ),
      "Context window unavailable",
    );
    await bodyContains(page, "Context window unavailable");
  }
  if (viewport.name === "mobile320" && theme === "light") {
    await select("Fixture B");
    await page.evaluate("window.fixtureReceiptNoIdentity()");
    await open();
    assert.ok((await label()).includes("estimated"));
    assert.ok(
      (await detail()).includes(
        "Last receipt has no confirmed model identity.",
      ),
    );
    await dismiss();
    await page.evaluate("window.fixtureCompaction()");
    await open();
    assert.ok((await label()).includes("estimated 8%"));
    const compact = await detail();
    assert.ok(compact.includes("Estimated after compaction."), compact);
    await capture(page, name + "-compaction-estimate");
    await dismiss();
    await select("Fixture no limit");
    await page.evaluate("window.fixtureReceiptNoLimit()");
    await open();
    equal(await label(), "Context window unavailable");
    const unknownExplicit = await detail();
    assert.ok(
      unknownExplicit.includes("Last receipt: 28.0k tokens") &&
        unknownExplicit.includes("Last measured on Fixture no limit") &&
        unknownExplicit.includes("context limit is unavailable"),
      unknownExplicit,
    );
    await capture(page, name + "-explicit-unknown");
    await dismiss();
  }
  const height = await page.evaluate(
    "document.querySelector('.sable-cmp-card').getBoundingClientRect().height",
  );
  between(height, 84, 90, "Composer remains compact");
  equal(height, initial, "Model switching must not resize composer");
  return {
    initial,
    a,
    switched,
    details,
    returned,
    measured,
    after,
    afterDetail,
    autoKnown,
    autoDetail,
    autoUnknown,
    autoUnknownDetail,
    height,
  };
}

const extraWorkViewports = [
  viewports[0],
  viewports[1],
  viewports[2],
  {
    name: "desktop1440",
    width: 1440,
    height: 900,
    mobile: false,
    panelWidth: "100%",
  },
];
async function workspaceCompactCheck(page, viewport, theme, state, name) {
  await page.wait("document.querySelector('.rail-head [role=tab]')");
  if (
    !(await page.evaluate(
      "Boolean(document.querySelector('#rail-pane-review[data-active]'))",
    ))
  ) {
    await activate(
      page,
      "document.querySelector('.rail-tablist [data-tab=\"review\"]')",
    );
  }
  await page.wait(
    "document.querySelector('#rail-pane-review[data-active] .rail-col')",
  );
  const isEmptyClean = [
    "compact-local-clean",
    "compact-local-unstarted",
  ].includes(state);
  const snap =
    await page.evaluate(`(()=>{const pane=document.querySelector('#rail-pane-review[data-active]'),bar=pane.querySelector('.ch-bar'),b=bar?.getBoundingClientRect(),head=document.querySelector('.rail-head').getBoundingClientRect(); const all=[...pane.querySelectorAll('button')].filter(x=>x.querySelector('.lucide-github')&&x.getBoundingClientRect().height);
    return {text:pane.innerText,branch:bar?.querySelector('.ch-branch')?.innerText??null,connect:all.map(x=>({name:x.getAttribute('aria-label')||x.innerText,toolbar:bar?.contains(x)??false,width:x.getBoundingClientRect().width,height:x.getBoundingClientRect().height})),barHeight:b?.height??0,barWidth:b?.width??0,barScroll:bar?.scrollWidth??0,headHeight:head.height,overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  assert.ok(
    !snap.overflow && snap.barScroll <= snap.barWidth + 1,
    "Workspace chrome contained",
  );
  if (workspaceCompactBaseline) {
    equal(
      snap.branch,
      "Edited in this session",
      "Baseline misleading local label",
    );
    equal(
      snap.connect.length,
      isEmptyClean ? 2 : 1,
      "Baseline duplicate Connect action",
    );
    if (viewport.mobile)
      equal(snap.connect[0].name, "", "Baseline icon-only button unnamed");
  } else {
    equal(
      snap.branch,
      isEmptyClean ? null : "Workspace",
      "Compact truthful local label only when useful",
    );
    equal(
      snap.barHeight,
      isEmptyClean ? 0 : 40,
      "No redundant secondary header in settled local empty state",
    );
    equal(snap.connect.length, 1, "Exactly one Connect action when supported");
    equal(
      snap.connect[0].name,
      "Connect GitHub",
      "Connect action named on all viewports",
    );
    equal(
      snap.connect[0].toolbar,
      !isEmptyClean,
      "Center action only for clean/initial empty state",
    );
  }
  if (state === "compact-local-stale")
    assert.ok(
      snap.text.includes("No changes in last known diff") &&
        snap.text.includes("Could not verify current workspace changes."),
    );
  if (state === "compact-local-error")
    assert.ok(
      snap.text.includes("Changes unavailable") &&
        snap.text.includes("Could not verify current workspace changes."),
    );
  if (state === "compact-local-loading")
    assert.ok(snap.text.includes("Loading changes"));
  if (state === "compact-local-clean")
    assert.ok(snap.text.includes("No local changes"));
  if (state === "compact-local-unstarted")
    assert.ok(snap.text.includes("No changes yet"));
  {
    const target = isEmptyClean
      ? "document.querySelector('#rail-pane-review[data-active] .rail-empty button:has(.lucide-github)')"
      : "document.querySelector('#rail-pane-review[data-active] .ch-bar button:has(.lucide-github)')";
    await activate(page, target);
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='connect-repo').length",
      ),
      1,
      "Connect click invokes existing callback once",
    );
  }
  if (
    [
      "compact-local-clean",
      "compact-local-stale",
      "compact-local-error",
    ].includes(state)
  ) {
    await activate(
      page,
      "[...document.querySelectorAll('#rail-pane-review[data-active] button')].find(b=>b.innerText==='Refresh changes')",
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='refresh-diff').length",
      ),
      1,
      "Refresh still available",
    );
  }
  if (!workspaceCompactBaseline && state === "compact-local-clean") {
    const center =
      "document.querySelector('#rail-pane-review[data-active] .rail-empty button[aria-label=\"Connect GitHub\"]')";
    const toolbar =
      "document.querySelector('#rail-pane-review[data-active] .ch-bar button[aria-label=\"Connect GitHub\"]')";
    await page.evaluate(
      `(${center}).focus();window.fixtureCompactLocalState("compact-local-changed")`,
    );
    await page.wait(
      `Boolean(${toolbar})&&document.activeElement===(${toolbar})`,
    );
    await page.evaluate(
      'window.fixtureCompactLocalState("compact-local-clean")',
    );
    await page.wait(`Boolean(${center})&&document.activeElement===(${center})`);
    const tab = "document.querySelector('.rail-tablist [data-tab=\"review\"]')";
    await page.evaluate(
      `(${tab}).focus();window.fixtureCompactLocalState("compact-local-changed")`,
    );
    await page.wait(`Boolean(${toolbar})&&document.activeElement===(${tab})`);
    snap.focusTransfer = "both directions, no focus theft";
  }
  await capture(page, name);
  return snap;
}
async function workspaceExtraCheck(page, viewport, theme, state, name) {
  const labels = {
    review: "Changes",
    files: "Files",
    preview: "Browser",
    terminal: "Terminal",
    deploy: "Deploy",
    tasks: "Tasks",
    context: "Context",
    agents: "Agents",
  };
  await page.wait("document.querySelector('.rail-head [role=tab]')");
  await delay(250);
  const pick = async (id) => {
    const tab = `document.querySelector('.rail-tablist [data-tab="${id}"]')`;
    if (await page.evaluate(`Boolean(${tab})`)) await activate(page, tab);
    else {
      await activate(page, "document.querySelector('.rail-more')");
      const item = `[...document.querySelectorAll('[role=menuitem]')].find(e=>e.innerText.startsWith(${JSON.stringify(labels[id])}))`;
      await activate(page, item);
    }
    await page.wait(`document.querySelector('#rail-pane-${id}[data-active]')`);
    await delay(250);
  };
  const geometry = await page.evaluate(
    `(()=>{const rail=document.querySelector('.sable-rail'),head=rail.querySelector('.rail-head'),r=rail.getBoundingClientRect();return {width:r.width,headHeight:head.getBoundingClientRect().height,headOverflow:head.scrollWidth>head.clientWidth,overflow:document.documentElement.scrollWidth>innerWidth}})()`,
  );
  equal(geometry.overflow, false, "No document overflow");
  equal(geometry.headOverflow, false, "No rail header overflow");
  await capture(page, name + "-rail");
  if (state.startsWith("preview-lifecycle-hook-")) {
    const pane = "document.querySelector('#rail-pane-preview[data-active]')";
    const address = `${pane}.querySelector('[aria-label="Browser route or address"]')`;
    await page.wait(
      "window.fixtureCalls.some(c=>c[0]==='actual-hook-state'&&c[1].sessionId==='fixture-session'&&c[1].status==='ready')",
    );
    await page.evaluate("window.fixturePreviewAvailable(true)");
    await page.wait(
      "document.querySelector('[aria-label=\"Browser viewport\"] img')",
    );
    await page.wait(`${address}.value==='/'`);
    if (state.endsWith("command")) {
      await page.evaluate("window.fixtureActualPoll('idle')");
      await page.wait(
        `${pane}.querySelector('[data-local-preview-status] button')`,
      );
      await page.evaluate("window.fixtureActualHoldPost()");
      await activate(
        page,
        `${pane}.querySelector('[data-local-preview-status] button')`,
      );
      await page.wait("typeof window.fixtureReleaseOldPost==='function'");
    } else {
      await page.evaluate("window.fixtureActualPoll('ready',true)");
      await page.wait("typeof window.fixtureReleaseOldPoll==='function'");
    }
    await page.evaluate("window.fixturePreviewSwitch()");
    await delay(400);
    const nextRequests = () =>
      page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&c[1].path.includes('/fixture-session-next/')).map(c=>c[1])",
      );
    const first = await nextRequests();
    console.log("actual hook new-session commands", JSON.stringify(first));
    await capture(page, name + "-switched");
    assert.ok(
      first.every(
        (r) => r.body?.url !== "https://fixture-workspace.invalid:3000/",
      ),
      "New session must never navigate old ready URL",
    );
    await page.wait(
      "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&c[1].path==='/api/sessions/fixture-session-next/dev-server'&&c[1].method==='POST').length===1",
    );
    await page.wait(
      "window.fixtureCalls.some(c=>c[0]==='workspace-request'&&c[1].path.includes('/fixture-session-next/')&&c[1].body?.url==='https://fixture-next.invalid:3000/')",
    );
    await page.evaluate(
      state.endsWith("command")
        ? "window.fixtureReleaseOldPost()"
        : "window.fixtureReleaseOldPoll()",
    );
    await delay(300);
    const final = await nextRequests();
    equal(
      final.filter((r) => r.path.endsWith("/dev-server") && r.method === "POST")
        .length,
      1,
      "New identity starts exactly once",
    );
    assert.ok(
      final.every(
        (r) =>
          r.body?.url !== "https://fixture-workspace.invalid:3000/" &&
          r.body?.url !== "https://fixture-stale.invalid:3000/",
      ),
      "Old in-flight response cannot navigate new browser",
    );
    equal(await page.evaluate(`${address}.value`), "/");
    geometry.identity = final;
  } else if (state.startsWith("preview-lifecycle")) {
    const started = () =>
      page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='preview-start').map(c=>c[1])",
      );
    const pane = "document.querySelector('#rail-pane-preview[data-active]')";
    const status = `${pane}?.querySelector('[data-local-preview-status]')`;
    if (state !== "preview-lifecycle-first-idle")
      equal(
        (await started()).length,
        0,
        "No automatic local launch on already ready or external preview",
      );
    await pick("preview");
    if (state === "preview-lifecycle-first-idle") {
      await page.wait(
        "window.fixtureCalls.filter(c=>c[0]==='preview-start').length===1",
      );
      await delay(250);
      equal(
        (await started()).length,
        1,
        "First active idle preview starts once",
      );
      equal((await started())[0].options, { openInNewTab: false });
      await pick("files");
      await pick("preview");
      equal((await started()).length, 1, "Pane revisit does not start again");
    } else if (state === "preview-lifecycle-external") {
      await page.wait(
        `${pane}.querySelector('[aria-label="Browser route or address"]').value==='https://external-preview.invalid/'`,
      );
      equal(
        (await started()).length,
        0,
        "External deployment target never auto-launches local server",
      );
      equal(await page.evaluate(`!!${status}`), false);
      equal(
        await page.evaluate(
          `!!${pane}.querySelector('[aria-label="Open in new tab"]')`,
        ),
        true,
      );
    } else {
      await page.wait(
        "document.querySelector('[aria-label=\"Browser viewport\"] img')",
      );
      await page.wait(
        `${pane}.querySelector('[aria-label="Browser route or address"]').value==='/'`,
      );
      equal(
        (await started()).length,
        0,
        "Existing ready preview does not start",
      );
      const terminalState = state.endsWith("error") ? "error" : "idle";
      await page.evaluate(
        `window.fixturePreviewState(${JSON.stringify(terminalState)})`,
      );
      await delay(300);
      const before = await page.evaluate(
        `(()=>{const p=${pane};const row=p.querySelector('[data-local-preview-status]')??[...p.querySelectorAll('p[role=status]')].find(x=>x.textContent.includes('Local dev server'));return {text:row?.textContent,height:row?.getBoundingClientRect().height,externalLink:!!p.querySelector('[aria-label="Open in new tab"]'),overflow:p.scrollWidth>p.clientWidth}})()`,
      );
      console.log("preview recovery metrics", JSON.stringify(before));
      await capture(page, name + "-offline");
      equal(
        (await started()).length,
        0,
        "Previously ready local preview does not auto-launch again",
      );
      assert.ok(
        before.text?.includes("Local preview unavailable") &&
          !before.text.includes("menu"),
        "Compact actionable status replaces dead instruction",
      );
      equal(
        before.externalLink,
        false,
        "No external open for unavailable local server",
      );
      equal(before.overflow, false);
      const retry = `${status}?.querySelector('button')`;
      await page.wait(retry);
      await activate(page, retry);
      await page.wait(
        "window.fixtureCalls.filter(c=>c[0]==='preview-start').length===1",
      );
      equal((await started())[0].options, { openInNewTab: false });
      await page.wait(`${retry}?.disabled`);
      await page.evaluate(`(${retry}).click()`);
      equal((await started()).length, 1, "In-flight retry cannot duplicate");
      await page.evaluate("window.fixturePreviewState('ready')");
      await page.wait(`!${status}`);
      await page.evaluate("window.fixturePreviewState('error')");
      await page.wait(status);
      await page.evaluate("window.fixturePreviewAvailable(false)");
      await page.wait(`!${retry} || ${retry}.disabled`);
      equal((await started()).length, 1, "Unavailable workspace cannot start");
      await page.evaluate("window.fixturePreviewAvailable(true)");
      await page.wait(`${retry} && !${retry}.disabled`);
      const input = `${pane}.querySelector('[aria-label="Browser route or address"]')`;
      await page.evaluate(`(${input}).focus();(${input}).select()`);
      await page.send("Input.insertText", {
        text: "https://external-preview.invalid/",
      });
      await press(page, "Enter");
      await page.wait(`${input}.value==='https://external-preview.invalid/'`);
      await page.wait(`!${status}`);
      equal(
        (await started()).length,
        1,
        "External browsing does not restart local service",
      );
      await page.evaluate("window.fixturePreviewSwitch()");
      await page.wait(
        "window.fixtureCalls.filter(c=>c[0]==='preview-start').length===2",
      );
      equal((await started())[1].sessionId, "fixture-session-next");
      equal((await started())[1].options, { openInNewTab: false });
      geometry.preview = before;
    }
  } else if (state === "rail-key") {
    const current =
      "document.querySelector('.rail-tablist [aria-selected=true]')";
    await page.evaluate(`(${current}).focus()`);
    await page.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "End",
      code: "End",
      windowsVirtualKeyCode: 35,
      nativeVirtualKeyCode: 35,
    });
    await page.wait("document.querySelector('#rail-pane-agents[data-active]')");
    await page.wait("document.activeElement.matches('.rail-more')");
    await press(page, "Home");
    await page.wait("document.querySelector('#rail-pane-review[data-active]')");
  } else if (state === "terminal-ime") {
    await pick("terminal");
    const input =
      "document.querySelector('[aria-label=\"Terminal command input\"]')";
    await page.wait(input);
    await page.evaluate(`(${input}).focus()`);
    await page.send("Input.insertText", { text: "echo fixture-only" });
    await page.wait(`(${input}).value==='echo fixture-only'`);
    const allowed = await page.evaluate(
      `(${input}).dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))`,
    );
    await delay(250);
    const commands = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&c[1].path.endsWith('/terminal')&&c[1].method==='POST')",
    );
    assert.ok(
      allowed && commands.length === 0,
      "IME confirmation must not invoke terminal: " +
        JSON.stringify({ allowed, commands }),
    );
    for (const key of ["Enter", "ArrowUp", "ArrowDown", "Tab"]) {
      assert.ok(
        await page.evaluate(
          `(${input}).dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},isComposing:false,keyCode:229,bubbles:true,cancelable:true}))`,
        ),
      );
    }
    await press(page, "Enter");
    await bodyContains(page, "Local mock output");
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&c[1].path.endsWith('/terminal')&&c[1].method==='POST').length",
      ),
      1,
    );
    await capture(page, name + "-terminal");
    const terminal = await page.evaluate(
      `(()=>{const screen=document.querySelector('.tm-screen'),cmd=document.querySelector('.tm-cmd-raw'),title=document.querySelector('.tm-chrome-bar .rail-bar-title');return {screenWidth:screen.clientWidth,scrollWidth:screen.scrollWidth,cmdColor:getComputedStyle(cmd).color,cmdBg:getComputedStyle(cmd).backgroundColor,titleColor:getComputedStyle(title).color,inputWidth:document.querySelector('.tm-live-input').getBoundingClientRect().width,miniTargetWidths:[...document.querySelectorAll('.tm-mini-btn')].map(b=>b.getBoundingClientRect().width)}})()`,
    );
    geometry.terminal = terminal;
    assert.ok(
      terminal.cmdBg === "rgba(0, 0, 0, 0)" &&
        terminal.screenWidth + 1 >= terminal.scrollWidth &&
        terminal.titleColor === "rgb(201, 209, 217)" &&
        terminal.inputWidth >= 64 &&
        terminal.miniTargetWidths.every((w) => w >= 24),
      "Terminal must retain readable dark colors and contained output: " +
        JSON.stringify(terminal),
    );
  } else if (
    state === "browser-ime" ||
    state === "stale" ||
    state === "offline"
  ) {
    await pick("preview");
    if (state === "offline") {
      await bodyContains(page, "Offline");
      const metrics = await page.evaluate(
        `(()=>{const p=document.querySelector('#rail-pane-preview');return {enabled:[...p.querySelectorAll('button[aria-label]')].filter(x=>!x.disabled&&x.offsetWidth).map(x=>x.getAttribute('aria-label')),body:p.innerText,disabled:p.querySelector('input[aria-label="Browser route or address"]').disabled}})()`,
      );
      assert.ok(metrics.body.includes("Start a workspace to browse"));
      assert.ok(
        !metrics.body.includes("A running workspace is required to browse."),
      );
      geometry.offlineBrowser = metrics;
      await capture(page, name + "-offline-browser");
      assert.ok(
        metrics.disabled &&
          !metrics.body.includes("Browser ready") &&
          metrics.enabled.filter((x) =>
            ["Back", "Forward", "Reload"].includes(x),
          ).length === 0,
        "Offline controls must be honest: " + JSON.stringify(metrics),
      );
      await pick("terminal");
      await bodyContains(page, "Sandbox offline");
      await bodyContains(page, "Retained previous terminal output");
      assert.ok(
        await page.evaluate(
          "document.querySelector('[aria-label=\"Terminal command input\"]').disabled",
        ),
      );
      await pick("files");
      await bodyContains(page, "Workspace not active yet.");
      await pick("review");
      await bodyContains(page, "live-only.ts");
      await capture(page, name + "-offline-review");
      assert.ok(
        await page.evaluate("document.body.innerText.includes('Last known')"),
        "Retained offline diff must not pretend to be live",
      );

      equal(
        await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&c[1].method==='POST'&&(c[1].path.endsWith('/terminal')||c[1].path.endsWith('/agent-browser'))).length",
        ),
        0,
        "Offline workspace issues no commands",
      );
    } else {
      await page.wait(
        "document.querySelector('[aria-label=\"Browser viewport\"] img')",
      );
      await bodyContains(page, "Live");
      if (state === "stale") {
        await page.evaluate("window.fixtureBrowserFail()");
        await bodyContains(page, "Last known frame · not live");
        assert.ok(
          await page.evaluate(
            "Boolean(document.querySelector('[aria-label=\"Browser viewport\"] img'))",
          ),
        );
        await capture(page, name + "-stale");
      } else {
        const viewportButton =
          "document.querySelector('[aria-label=\"Browser viewport\"]')";
        await page.evaluate(`(${viewportButton}).focus()`);
        const allowed = await page.evaluate(
          `(${viewportButton}).dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:false,keyCode:229,bubbles:true,cancelable:true}))`,
        );
        await delay(250);
        const commands = await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&c[1].body?.op==='press')",
        );
        assert.ok(
          allowed && commands.length === 0,
          "IME boundary must not send remote key: " +
            JSON.stringify({ allowed, commands }),
        );
        await page.evaluate(
          `(${viewportButton}).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true,cancelable:true}))`,
        );
        assert.ok(
          await page.evaluate(`document.activeElement===${viewportButton}`),
          "Composing Escape must not blur remote viewport",
        );
        await press(page, "Enter");
        await page.wait(
          "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&c[1].body?.op==='press').length===1",
        );
        if (viewport.name === "mobile320" && theme === "light") {
          const countOps = () =>
            page.evaluate(
              "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&['scroll','click','dblclick'].includes(c[1].body?.op)).length",
            );
          const before = await countOps();
          const point = await page.evaluate(
            `(()=>{const r=document.querySelector('[aria-label="Browser viewport"] img').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
          );
          const touch = (type, points) =>
            page.send("Input.dispatchTouchEvent", {
              type,
              touchPoints: points.map((p, id) => ({ ...p, id })),
            });
          await touch("touchStart", [point]);
          await touch("touchMove", [{ x: point.x, y: point.y - 40 }]);
          await touch("touchCancel", []);
          await delay(250);
          equal(
            await countOps(),
            before,
            "Cancelled touch sends no remote pointer op",
          );
          await touch("touchStart", [
            { x: point.x - 20, y: point.y },
            { x: point.x + 20, y: point.y },
          ]);
          await touch("touchMove", [
            { x: point.x - 35, y: point.y - 30 },
            { x: point.x + 35, y: point.y - 30 },
          ]);
          await touch("touchEnd", []);
          await delay(250);
          equal(
            await countOps(),
            before,
            "Multi-touch sends no remote pointer op",
          );
          await touch("touchStart", [{ x: point.x, y: point.y + 35 }]);
          await touch("touchMove", [{ x: point.x, y: point.y - 35 }]);
          await touch("touchEnd", []);
          await page.wait(
            `window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&['scroll','click','dblclick'].includes(c[1].body?.op)).length===${before + 1}`,
          );
          const last = await page.evaluate(
            "window.fixtureCalls.filter(c=>c[0]==='workspace-request'&&['scroll','click','dblclick'].includes(c[1].body?.op)).at(-1)[1].body.op",
          );
          equal(last, "scroll", "Single swipe sends precisely one scroll");
          await delay(250);
          equal(
            await countOps(),
            before + 1,
            "No synthetic click after scrolling",
          );
        }
        await capture(page, name + "-browser");
      }
    }
  } else if (state === "tasks-empty") {
    await pick("tasks");
    await bodyContains(page, "No tasks yet");
    assert.ok(
      !(await page.evaluate(
        "document.body.innerText.includes('When the agent plans multi-step work')",
      )),
      "Empty tasks should not repeat their purpose",
    );
  } else if (state === "tasks-long") {
    await pick("tasks");
    await bodyContains(page, "1 of 3 done");
    const metrics = await page.evaluate(
      `(()=>{const li=document.querySelector('.tk-item[data-status=in_progress]'),txt=li.querySelector('.tk-text'),range=document.createRange();range.selectNodeContents(txt);const bounds=li.getBoundingClientRect();return {inside:[...range.getClientRects()].every(r=>r.right<=bounds.right+1&&r.left>=bounds.left),width:txt.clientWidth,scrollWidth:txt.scrollWidth,text:li.textContent}})()`,
    );
    geometry.taskText = metrics;
    await capture(page, name + "-tasks");
    assert.ok(
      metrics.text.includes("In progress:"),
      "Per-task status is available to assistive technology",
    );
    assert.ok(
      metrics.inside && metrics.scrollWidth <= metrics.width + 1,
      "Long task label must remain readable: " + JSON.stringify(metrics),
    );
  } else if (state === "files-key" || state === "loading") {
    await pick("files");
    if (state === "loading") {
      await bodyContains(page, "Reading the folder");
      await capture(page, name + "-loading");
      return geometry;
    }
    const treeRow = '[data-key="README.md"]';
    const mention = treeRow + ' button[aria-label^="Mention"]';
    await page.wait(`document.querySelector(${JSON.stringify(treeRow)})`);
    await focus(page, treeRow);
    await focus(page, mention);
    await press(page, "Enter");
    const mentions = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='mention')",
    );
    assert.equal(
      mentions.length,
      1,
      "Nested mention keyboard action must not open file",
    );
    equal(mentions[0][1], "@README.md");
    const mentionPoint = await page.evaluate(
      `(()=>{const el=document.querySelector(${JSON.stringify(mention)});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
    );
    await page.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...mentionPoint,
    });
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      ...mentionPoint,
    });
    await page.wait(
      "window.fixtureCalls.filter(c=>c[0]==='mention').length===2",
    );
    await focus(page, treeRow);
    await press(page, "Tab");
    await page.wait(
      `document.activeElement.matches(${JSON.stringify(mention)})`,
    );
    await focus(page, treeRow);
    await press(page, "Enter");
    await page.wait("document.querySelector('.fp-head')");
    const tab = await page.evaluate(
      `(()=>{const t=document.querySelector('[aria-label="Open workspace files"] [aria-selected=true]'),c=document.querySelector('[aria-label="Close README.md"]');const bar=document.querySelector('.fp-actions'),b=bar.getBoundingClientRect();return {tag:t.tagName,closeWidth:c.getBoundingClientRect().width,closeHeight:c.getBoundingClientRect().height,barWidth:bar.clientWidth,barScrollWidth:bar.scrollWidth,barInside:[...bar.querySelectorAll('button,.fp-size')].every(e=>{const q=e.getBoundingClientRect();return q.right<=b.right+1})}})()`,
    );
    geometry.fileTab = tab;
    equal(
      tab.tag,
      "BUTTON",
      "Selected file tab is the actual keyboard target: " + JSON.stringify(tab),
    );
    assert.ok(
      tab.closeWidth >= 24 && tab.closeHeight >= 24,
      "Close file has 24px effective target: " + JSON.stringify(tab),
    );
    assert.ok(
      tab.barInside && tab.barScrollWidth <= tab.barWidth + 1,
      "File action row contained: " + JSON.stringify(tab),
    );
    await capture(page, name + "-files");
    await activate(
      page,
      "document.querySelector('[aria-label=\"Back to files\"]')",
    );
    const filter =
      "document.querySelector('[aria-label=\"Filter workspace files\"]')";
    await page.wait(filter);
    await page.evaluate(`(${filter}).focus()`);
    await page.send("Input.insertText", { text: "very-long-file-name" });
    const longRow =
      "[...document.querySelectorAll('[role=treeitem]')].find(r=>r.getAttribute('data-key').endsWith('.md')&&r.innerText.includes('very-long-file-name'))";
    await activate(page, longRow);
    await page.wait(
      "document.querySelector('.fp-actions [aria-label=\"View mode\"]')",
    );
    const preview = await page.evaluate(
      `(()=>{const bar=document.querySelector('.fp-actions'),r=bar.getBoundingClientRect();return {width:bar.clientWidth,scrollWidth:bar.scrollWidth,buttons:[...bar.querySelectorAll('button')].every(b=>{const q=b.getBoundingClientRect();return q.left>=r.left&&q.right<=r.right+1})}})()`,
    );
    geometry.filePreview = preview;
    assert.ok(
      preview.scrollWidth <= preview.width + 1 && preview.buttons,
      "File preview controls remain inside rail: " + JSON.stringify(preview),
    );
    await capture(page, name + "-long-file");
    const list = '[aria-label="Open workspace files"]';
    const activeTab = list + " [role=tab][aria-selected=true]";
    const activeClose = await page.evaluate(
      `(()=>{const l=document.querySelector(${JSON.stringify(list)}).getBoundingClientRect(),t=document.querySelector(${JSON.stringify(activeTab)}),c=t.parentElement.querySelector('button[aria-label^="Close"]').getBoundingClientRect();return c.right<=l.right+1&&c.left>=l.left})()`,
    );
    assert.ok(
      activeClose,
      "Active file close remains visible in the scrollable tab strip",
    );
    await focus(page, activeTab);
    await press(page, "Home");
    await page.wait(
      "document.activeElement.matches('[data-file-tab-index=\"0\"][aria-selected=true]')",
    );
    await page.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "End",
      code: "End",
      windowsVirtualKeyCode: 35,
      nativeVirtualKeyCode: 35,
    });
    await page.wait(
      "document.activeElement.matches('[data-file-tab-index=\"2\"][aria-selected=true]')",
    );
    await press(page, "Tab");
    await page.wait(
      "document.activeElement.getAttribute('aria-label')?.startsWith('Close very-long-file-name')",
    );
    await press(page, "Enter");
    await page.wait("!document.querySelector('[data-file-tab-index=\"2\"]')");
    await page.wait(
      "document.activeElement.matches('[data-file-tab-index=\"1\"][aria-selected=true]')",
    );
  } else if (
    state === "diff-error" ||
    state === "diff-loading" ||
    state === "diff-stale" ||
    state === "diff-clean" ||
    state === "diff-stale-empty"
  ) {
    await pick("review");
    await capture(page, name + "-diff-state");
    if (state === "diff-error") {
      assert.ok(
        await page.evaluate(
          "document.body.innerText.includes('Changes unavailable')&&!document.body.innerText.includes('working tree is clean')",
        ),
        "Failed live diff cannot claim a clean tree",
      );
    } else if (state === "diff-loading") {
      await bodyContains(page, "Loading changes…");
    } else if (state === "diff-clean") {
      await bodyContains(page, "The working tree is clean.");
      assert.ok(
        !(await page.evaluate(
          "document.body.innerText.includes('All files are synchronized with your active branch')",
        )),
        "A clean local diff cannot attest remote synchronization",
      );
    } else if (state === "diff-stale-empty") {
      await bodyContains(page, "No changes in last known diff");
      assert.ok(
        !(await page.evaluate(
          "document.body.innerText.includes('working tree is clean')",
        )),
      );
    } else {
      await bodyContains(page, "live-only.ts");
      assert.ok(
        await page.evaluate("document.body.innerText.includes('Last known')"),
        "Retained stale diff must be labeled",
      );
      const statusGeometry = await page.evaluate(
        `(()=>{const bar=document.querySelector('.ch-bar'),node=bar.querySelector('[data-last-known]'),label=node.getBoundingClientRect(),group=node.parentElement,actions=bar.querySelector('.rail-bar-actions').getBoundingClientRect(),host=bar.getBoundingClientRect();return {contained:label.left>=host.left&&label.right<=host.right,overlap:[...group.children].some(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.left<actions.right&&r.right>actions.left&&r.top<actions.bottom&&r.bottom>actions.top}),actionContained:actions.right<=host.right}})()`,
      );
      equal(
        statusGeometry,
        { contained: true, overlap: false, actionContained: true },
        "Last known status and actions must never overlap",
      );
    }
  } else if (state === "current") {
    await pick("review");
    await page.wait("document.body.innerText.includes('live-only.ts')");
    await capture(page, name + "-current-review");
    const row =
      "document.querySelector('.ch-item[data-diff-file-path=\"src/current/live-only.ts\"] .ch-row')";
    // A small diff auto-expands on initial load. Verify collapse then expand.
    await page.wait(`${row}.getAttribute('aria-expanded')==='true'`);
    await activate(page, row);
    await page.wait(`${row}.getAttribute('aria-expanded')==='false'`);
    await activate(page, row);
    await page.wait(
      "document.querySelector('.ch-item[data-diff-file-path=\"src/current/live-only.ts\"] .ch-diff')",
    );
    await activate(
      page,
      "document.querySelector('[aria-label=\"Open live-only.ts\"]')",
    );
    await page.wait(
      "document.querySelector('#rail-pane-files[data-active] [role=tab][aria-selected=true][aria-label=\"src/current/live-only.ts\"]')",
    );
    await page.wait(
      "window.fixtureCalls.some(c=>c[0]==='workspace-request'&&c[1].path.endsWith('/files/content'))",
    );
  }
  return geometry;
}

const publicViewports = [
  viewports[0],
  viewports[1],
  {
    name: "desktop1440",
    width: 1440,
    height: 900,
    mobile: false,
    panelWidth: "100%",
  },
];
async function sidebarBalanceCheck(page, viewport, _theme, _state, name) {
  const balanceRow =
    "[...document.querySelectorAll('button')].find(b=>b.firstElementChild?.textContent==='Usage & balance')";
  const balance = `(${balanceRow})?.lastElementChild`;
  await page.wait("typeof window.fixtureSetSidebarBalance==='function'");
  await focus(page, '[data-sidebar="trigger"]');
  await press(page, "Enter");
  await page.wait(
    "document.querySelector('[aria-label=\"Open profile menu\"]') && window.fixtureCalls.some(c=>c[0]==='public-request'&&c[1].path==='/api/billing/me')",
  );
  await focus(page, '[aria-label="Open profile menu"]');
  await press(page, "Enter");
  await page.wait(`Boolean(${balance})`);
  const snapshot = () =>
    page.evaluate(
      `(()=>{const value=${balance},row=value.closest('button'),r=row.getBoundingClientRect(),visible=value.querySelector('[aria-hidden=true]');return {text:visible?.textContent??value.textContent,title:value.title,announcement:value.querySelector('.sr-only')?.textContent??null,width:r.width,height:r.height,fits:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,overflow:document.documentElement.scrollWidth>innerWidth}})()`,
    );
  const accessibleName = async () => {
    const { result } = await page.send("Runtime.evaluate", {
      expression: balanceRow,
      returnByValue: false,
    });
    const { nodes } = await page.send("Accessibility.getPartialAXTree", {
      objectId: result.objectId,
      fetchRelatives: false,
    });
    return nodes.find((node) => node.role?.value === "button")?.name?.value;
  };
  const confirmed = async (text) => {
    await page.wait(`(${balance})?.textContent===${JSON.stringify(text)}`);
    const result = await snapshot();
    equal(
      result.text,
      text,
      "Display verified balance, including genuine zero",
    );
    equal(result.title, "", "Verified balance has no unavailable label");
    equal(result.announcement, null, "Verified balance has no stale status");
    assert.ok(
      (await accessibleName())?.includes(text),
      "Verified amount is accessible",
    );
    return result;
  };
  const unknown = async (title) => {
    const result = await snapshot();
    equal(result.text, "—", "Unavailable balance is never fabricated as zero");
    equal(result.title, title, "Compact tooltip describes balance state");
    equal(result.announcement, title, "Screen readers receive balance status");
    const name = await accessibleName();
    assert.ok(
      name?.includes(title) && !name.includes("—"),
      "Accessible name conveys status rather than dash",
    );
    return result;
  };
  const initial = await unknown("Checking balance");
  await capture(page, name + "-checking");
  await page.evaluate('window.fixtureSetSidebarBalance("positive")');
  const positive = await confirmed("$3.20");
  // A real mounted menu must update at the lot boundary without a new GET.
  await page.evaluate('window.fixtureSetSidebarBalance("expiring")');
  await confirmed("$3.20");
  const billingRequests =
    'window.fixtureCalls.filter(c=>c[0]==="public-request"&&c[1].path==="/api/billing/me").length';
  const requestsBeforeExpiry = await page.evaluate(billingRequests);
  await page.wait(`(${balance})?.title==="Balance unverified"`);
  const expired = await unknown("Balance unverified");
  equal(
    await page.evaluate(billingRequests),
    requestsBeforeExpiry,
    "Local expiry does not send another billing request",
  );
  await page.evaluate('window.fixtureSetSidebarBalance("recovered")');
  await confirmed("$12.34");
  await page.evaluate('window.fixtureSetSidebarBalance("missing-expiry")');
  await page.wait(`(${balance})?.title==="Balance unverified"`);
  const missingExpiry = await unknown("Balance unverified");
  await page.evaluate('window.fixtureSetSidebarBalance("positive")');
  await confirmed("$3.20");
  // Deliberately keep the original profile mounted while auth changes.
  // Even a valid second-account receipt cannot populate the first menu.
  await page.evaluate('window.fixtureSwitchSidebarViewer("fixture-viewer-b")');
  await page.wait(
    'window.fixtureCalls.some(c=>c[0]==="fixture-billing-owner"&&c[1]==="fixture-viewer-b")',
  );
  await page.wait(`(${balance})?.title==="Balance unverified"`);
  const ownerMismatch = await unknown("Balance unverified");
  await page.evaluate('window.fixtureSwitchSidebarViewer("fixture-user")');
  await confirmed("$3.20");
  await page.evaluate('window.fixtureSetSidebarBalance("error")');
  await page.wait(`(${balance})?.title==="Balance unverified"`);
  const stale = await unknown("Balance unverified");
  await capture(page, name + "-unverified");
  await page.evaluate('window.fixtureSetSidebarBalance("zero")');
  const zero = await confirmed("$0.00");
  await page.evaluate('window.fixtureSetSidebarBalance("recovered")');
  const recovery = await confirmed("$12.34");
  await capture(page, name + "-recovered");
  for (const item of [
    initial,
    positive,
    expired,
    missingExpiry,
    ownerMismatch,
    stale,
    zero,
    recovery,
  ]) {
    equal(
      item.height,
      positive.height,
      "Balance status does not enlarge the row",
    );
    equal(
      item.width,
      positive.width,
      "Balance status does not change menu width",
    );
    assert.ok(item.fits && !item.overflow, "Balance row fits viewport");
  }
  await activate(page, `${balanceRow}`);
  await page.wait(
    "window.fixtureCalls.some(c=>c[0]==='public-navigation'&&c[1]==='/settings/usage')",
  );
  await page.wait(`!(${balance})`);
  if (viewport.mobile)
    await page.wait(
      "!document.querySelector('[data-slot=sidebar][data-mobile=true]')",
    );
  return {
    initial,
    positive,
    expired,
    missingExpiry,
    ownerMismatch,
    stale,
    zero,
    recovery,
  };
}

async function reviewDraftCheck(page, _viewport, _theme, state, _name) {
  const snapshot = () =>
    page.evaluate(
      `(()=>({body:document.body.innerText,draft:document.querySelector('.sable-cmp-card textarea')?.value??null,requests:window.fixtureCalls.filter(c=>c[0]==="review-draft-request").map(c=>c[1])}))()`,
    );
  const typeSuffix = async () => {
    await focus(page, ".sable-cmp-card textarea");
    await page.evaluate(
      "(()=>{const el=document.querySelector('.sable-cmp-card textarea');el.setSelectionRange(el.value.length,el.value.length)})()",
    );
    await page.send("Input.insertText", { text: " + typed edit" });
  };
  const noOld = async () => {
    const s = await snapshot();
    assert.ok(
      !s.body.includes("Private A review prompt") &&
        !s.draft?.includes("Private A review prompt"),
      JSON.stringify(s),
    );
    return s;
  };
  if (state === "review-draft-url-prefill") {
    await page.wait(
      "document.querySelector('.sable-cmp-card textarea')?.value==='Fixture URL seed'",
    );
    await typeSuffix();
    await page.evaluate("window.fixtureSwitchReviewViewer()");
    await page.wait(
      "document.querySelector('.sable-cmp-card textarea')?.value==='Fixture URL seed'",
    );
    const s = await snapshot();
    equal(s.requests.length, 0);
    return s;
  }
  await page.wait(
    "window.fixtureCalls.filter(c=>c[0]==='review-draft-request').length===1",
  );
  if (state === "review-draft-mismatch") {
    await page.evaluate("window.fixtureReleaseReviewDraft()");
    if (reviewDraftBaseline) {
      await page.wait(
        "document.querySelector('.sable-cmp-card textarea')?.value.includes('Private A review prompt')",
      );
    } else {
      await bodyContains(page, "Review draft account could not be verified.");
      await noOld();
    }
    return await snapshot();
  }
  if (state === "review-draft-leave") {
    await page.evaluate("window.fixtureLeaveReviewToPrompt()");
    await page.wait(
      "document.querySelector('.sable-cmp-card textarea')?.value==='Fixture URL seed'",
    );
    await typeSuffix();
    await page.evaluate("window.fixtureReleaseReviewDraft()");
    await delay(200);
    const s = await snapshot();
    equal(
      s.draft,
      "Fixture URL seed + typed edit",
      "Late review fetch must not replace user-owned URL draft",
    );
    return s;
  }
  if (state === "review-draft-pending" || state === "review-draft-aba") {
    await page.evaluate("window.fixtureSwitchReviewViewer()");
    await delay(100);
    if (state === "review-draft-aba") {
      await page.evaluate("window.fixtureReturnReviewViewer()");
      await delay(100);
    }
    if (reviewDraftBaseline) {
      await page.evaluate("window.fixtureReleaseReviewDraft()");
      await page.wait(
        "document.querySelector('.sable-cmp-card textarea')?.value.includes('Private A review prompt receipt 1')",
      );
      return await snapshot();
    }
    const expected = state === "review-draft-aba" ? 3 : 2;
    await page.wait(
      `window.fixtureCalls.filter(c=>c[0]==='review-draft-request').length===${expected}`,
    );
    await page.evaluate("window.fixtureReleaseReviewDraft()");
    await delay(100);
    await noOld();
    await page.evaluate("window.fixtureReleaseReviewDraft()");
    await delay(100);
    if (state === "review-draft-aba") {
      await noOld();
      await page.evaluate("window.fixtureReleaseReviewDraft()");
      await page.wait(
        "document.querySelector('.sable-cmp-card textarea')?.value.includes('Private A review prompt receipt 3')",
      );
    } else {
      await bodyContains(page, "Review fix is not available for this account.");
      await noOld();
    }
    return await snapshot();
  }
  await page.evaluate("window.fixtureReleaseReviewDraft()");
  await page.wait(
    "document.querySelector('.sable-cmp-card textarea')?.value.includes('Private A review prompt receipt 1')",
  );
  await typeSuffix();
  const previous = await snapshot();
  if (
    state === "review-draft-same-selection" ||
    state === "review-draft-canonical-equivalent"
  ) {
    await page.evaluate("window.fixtureChangeReviewUnrelatedQuery()");
    await delay(200);
    if (reviewDraftBaseline) {
      equal((await snapshot()).requests.length, 2);
      await page.evaluate("window.fixtureReleaseReviewDraft()");
      await page.wait(
        "document.querySelector('.sable-cmp-card textarea')?.value.includes('Private A review prompt receipt 2')",
      );
      assert.ok(!(await snapshot()).draft.includes("typed edit"));
    } else {
      const s = await snapshot();
      equal(
        s.requests.length,
        1,
        "No refetch for unchanged scoped review selection",
      );
      equal(s.draft, previous.draft, "Preserve current typed review draft");
    }
    return await snapshot();
  }
  if (state === "review-draft-unverified") {
    await page.evaluate("window.fixtureClearReviewViewer()");
    await delay(100);
    const s = await snapshot();
    if (reviewDraftBaseline)
      assert.ok(
        s.body.includes("PR #123"),
        "Pre-fix private review metadata remains on screen",
      );
    else {
      await noOld();
      assert.ok(!s.body.includes("PR #123"));
      assert.ok(
        !s.body.includes("Validating review draft…"),
        "Unverified viewer must not claim a draft fetch is active",
      );
      equal(s.requests.length, 1);
    }
    return s;
  }
  await page.evaluate("window.fixtureSwitchReviewViewer()");
  await delay(100);
  if (reviewDraftBaseline) {
    const s = await snapshot();
    assert.ok(s.draft?.includes("Private A review prompt receipt 1"));
    assert.ok(s.body.includes("PR #123"));
    return s;
  }
  await noOld();
  assert.ok(!(await snapshot()).body.includes("PR #123"));
  await page.wait(
    "window.fixtureCalls.filter(c=>c[0]==='review-draft-request').length===2",
  );
  await page.evaluate("window.fixtureReleaseReviewDraft()");
  await bodyContains(page, "Review fix is not available for this account.");
  return await noOld();
}

async function newChatSaveCheck(page, _viewport, _theme, state, name) {
  await page.wait("document.querySelector('.sable-cmp-card textarea')");
  await delay(300);
  await focus(page, ".sable-cmp-card textarea");
  await page.send("Input.insertText", {
    text: "Fixture prompt stays until acknowledged",
  });
  await press(page, "Enter");
  await page.wait(
    "window.fixtureCalls.filter(c=>c[0]==='create-session').length===1",
  );
  const during = await page.evaluate(
    `(()=>({body:document.body.innerText,queue:!!document.querySelector('[aria-label="Queue message"]'),stop:!!document.querySelector('[aria-label="Stop response"]'),overlay:[...document.querySelectorAll('[role=status]')].some(e=>getComputedStyle(e).position==="fixed"&&e.getBoundingClientRect().height>=innerHeight-1),draft:document.querySelector('.sable-cmp-card textarea')?.value,sidebar:!!document.querySelector('[data-sidebar=trigger]'),inert:!!document.querySelector('.sable-cmp-card')?.closest('[inert]'),statusHidden:[...document.querySelectorAll('[role=status]')].find(e=>e.textContent==='Saving chat…')?.classList.contains('sr-only'),sendBusy:(()=>{const b=document.querySelector('[aria-label="Send message"]');return !!(b?.disabled&&b.getAttribute('aria-busy')==='true'&&b.querySelector('.lucide-loader-circle'))})()}))()`,
  );
  await capture(page, name + "-pending");
  if (newSaveBaseline) {
    assert.ok(during.body.includes("Starting workspace..."));
    assert.equal(during.overlay, true);
    assert.equal(during.queue, true);
    await page.evaluate("window.fixtureResolveNewChat()");
    return during;
  }
  assert.ok(during.body.includes("Saving chat…"), during.body);
  assert.ok(during.statusHidden, "Brief status must be screen-reader only");
  assert.ok(during.sendBusy, "Send button must display the pending spinner");
  assert.ok(!during.body.includes("Starting workspace"));
  assert.equal(during.overlay, false);
  assert.equal(during.queue, false);
  assert.equal(during.stop, false);
  assert.equal(
    during.inert,
    true,
    "Pending new-chat controls must not accept another input",
  );
  assert.equal(during.draft, "Fixture prompt stays until acknowledged");
  await press(page, "Enter");
  equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='create-session').length",
    ),
    1,
    "Duplicate keyboard submit blocked",
  );
  if (state === "new-save-success") {
    await page.wait(
      "[...document.querySelectorAll('[role=status]')].some(e=>e.textContent==='Saving chat…'&&!e.classList.contains('sr-only')&&getComputedStyle(e).position==='absolute')",
    );
  }
  if (state === "new-save-failure") {
    await page.evaluate("window.fixtureRejectNewChat()");
    await bodyContains(page, "Fixture save unavailable");
    await page.wait("!document.body.innerText.includes('Saving chat…')");
    equal(
      await page.evaluate(
        "document.querySelector('.sable-cmp-card textarea').value",
      ),
      "Fixture prompt stays until acknowledged",
    );
    assert.ok(
      await page.evaluate(
        "document.querySelector('[aria-label=\"Send message\"]').disabled===false",
      ),
    );
    await page.wait(
      "document.activeElement.matches('.sable-cmp-card textarea')",
    );
  } else if (
    state === "new-save-viewer-switch" ||
    state === "new-save-viewer-aba" ||
    state === "new-save-viewer-unverified"
  ) {
    if (state === "new-save-viewer-unverified") {
      await page.evaluate("window.fixtureClearNewChatViewer()");
      await page.wait("!document.querySelector('.sable-cmp-card textarea')");
      await bodyContains(page, "Account not verified");
      await page.evaluate("window.fixtureResolveNewChat()");
      await delay(150);
      equal(
        await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='public-navigation'&&c[1]==='/chats/fixture-chat').length",
        ),
        0,
      );
      await page.evaluate("window.fixtureReturnNewChatViewer()");
      await page.wait("document.querySelector('.sable-cmp-card textarea')");
      equal(
        await page.evaluate(
          "document.querySelector('.sable-cmp-card textarea').value",
        ),
        "",
      );
      return during;
    }
    await page.evaluate("window.fixtureSwitchNewChatViewer()");
    await page.wait(
      "document.querySelector('.sable-cmp-card textarea')?.value===''&&!document.body.innerText.includes('Saving chat…')",
    );
    if (state === "new-save-viewer-aba") {
      await page.evaluate("window.fixtureReturnNewChatViewer()");
      await delay(100);
    }
    await focus(page, ".sable-cmp-card textarea");
    await page.send("Input.insertText", { text: "New viewer prompt" });
    await press(page, "Enter");
    await page.wait(
      "window.fixtureCalls.filter(c=>c[0]==='create-session').length===2",
    );
    await page.evaluate("window.fixtureResolveNewChat()");
    await delay(150);
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='public-navigation'&&c[1]==='/chats/fixture-chat').length",
      ),
      0,
      "Old viewer reply cannot navigate at same URL",
    );
    await bodyContains(page, "Saving chat…");
    equal(
      await page.evaluate(
        "document.querySelector('.sable-cmp-card textarea').value",
      ),
      "New viewer prompt",
      "Old reply cannot erase or reset newer pending draft",
    );
    await page.evaluate("window.fixtureResolveNewChat()");
    await page.wait(
      "window.fixtureCalls.some(c=>c[0]==='public-navigation'&&c[1]==='/chats/fixture-chat-next')",
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='public-navigation'&&c[1].startsWith('/chats/fixture-chat')).length",
      ),
      1,
    );
    return during;
  } else if (
    state === "new-save-navigation" ||
    state === "new-save-return-navigation"
  ) {
    await page.evaluate("window.fixtureChangeNewChatTarget()");
    await delay(100);
    if (state === "new-save-return-navigation") {
      await page.evaluate("window.fixtureReturnNewChatTarget()");
      await delay(100);
    }
    await page.evaluate("window.fixtureResolveNewChat()");
    await page.wait("!document.body.innerText.includes('Saving chat…')");
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='public-navigation'&&c[1]==='/chats/fixture-chat').length",
      ),
      0,
      "Acknowledgement cannot hijack later navigation",
    );
  } else {
    await page.evaluate("window.fixtureResolveNewChat()");
    await page.wait(
      `window.fixtureCalls.some(c=>c[0]==='public-navigation'&&c[1]===${JSON.stringify(state === "new-save-child" ? "/chats/fixture-child" : "/chats/fixture-chat")})`,
    );
    await bodyContains(page, "Opening chat…");
    assert.ok(
      await page.evaluate(
        "(()=>{const b=document.querySelector('[aria-label=\"Send message\"]');return !!(b?.disabled&&b.getAttribute('aria-busy')==='true'&&b.querySelector('.lucide-loader-circle'))})()",
      ),
      "Spinner persists through acknowledged navigation",
    );
    if (state === "new-save-opening-navigation") {
      await page.evaluate("window.fixtureChangeNewChatTarget()");
      await page.wait("!document.body.innerText.includes('Opening chat…')");
    }
  }
  equal(
    await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='create-session').length",
    ),
    1,
  );
  return during;
}

async function publicCheck(page, viewport, theme, state, name) {
  await page.wait("document.querySelector('h1')");
  await delay(300);
  await capture(page, name + "-initial");
  const metrics = await page.evaluate(
    `(()=>({width:innerWidth,clientWidth:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth,heading:document.querySelector('h1').innerText}))()`,
  );
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    "No document overflow: " + JSON.stringify(metrics),
  );
  if (state.startsWith("landing")) {
    await bodyContains(page, "The agent keeps shipping.");
    await bodyContains(page, "1 vCPU / 4 GB");
    await bodyContains(page, "4 vCPU / 16 GB");
    await bodyContains(page, state === "landing-ngn" ? "₦2,000" : "$1.50");
    assert.ok(
      await page.evaluate(
        "document.querySelector('[aria-label=\"Interactive Entry workspace preview\"]')?.innerText.includes('Demo') && !document.body.innerText.includes('No model calls or credits used') && !document.body.innerText.includes('No account required')",
      ),
      "The preview is identified without the long disclaimer",
    );
    await bodyContains(page, "subject to your plan and available credits");
    await bodyContains(page, "Example workflows");
    await page.wait(
      "document.querySelector('[aria-label=\"Connected tools and integrations\"]')?.innerText.includes('Example run')",
    );
    if (!viewport.mobile) {
      const chapter =
        "[...document.querySelectorAll('button')].find(b=>b.querySelector('h2')?.innerText.includes('Keep working'))";
      await page.evaluate(`(${chapter}).click()`);
    }
    await bodyContains(page, "Example · cloud handoff");
    assert.ok(
      await page.evaluate(
        "!document.body.innerText.includes('tests verified offline')&&!document.body.innerText.includes('persist every edit')",
      ),
      "Illustrative metrics must not imply measured results or absolute durability",
    );
    if (viewport.mobile) {
      await focus(page, '[aria-label="Open menu"]');
      await press(page, "Enter");
      await page.wait("document.querySelector('[aria-label=\"Close menu\"]')");
      await capture(page, name + "-menu");
      assert.ok(
        await page.evaluate(
          `document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",isComposing:true,bubbles:true,cancelable:true}))`,
        ),
      );
      await page.wait("document.querySelector('[aria-label=\"Close menu\"]')");
      await press(page, "Escape");
      await page.wait("document.querySelector('[aria-label=\"Open menu\"]')");
      await page.wait(
        "document.activeElement.getAttribute('aria-label')==='Open menu'",
      );
    }
  } else if (state.startsWith("login")) {
    await bodyContains(
      page,
      state === "login-pricing"
        ? "Sign in to choose a pass"
        : "Sign in to Entry",
    );
    const buttons = await page.evaluate(
      `[...document.querySelectorAll('button')].filter(b=>b.innerText.startsWith("Sign in with")).map(b=>({text:b.innerText,h:b.getBoundingClientRect().height,w:b.getBoundingClientRect().width}))`,
    );
    equal(buttons.length, 3);
    assert.ok(
      buttons.every((b) => b.h >= 40 && b.w <= viewport.width),
      "Sign-in choices must fit",
    );
  } else if (state.startsWith("onboard")) {
    await bodyContains(page, "Set up Entry");
    await bodyContains(page, "Step 1 of 2");
    await bodyContains(page, "Account");
    await bodyContains(page, "GitHub");
    await bodyContains(page, "Optional");
    assert.ok(
      await page.evaluate(
        "!document.getElementById('onboarding-step-1').textContent.includes('separate, optional step')",
      ),
      "The account step must not repeat the optional GitHub heading",
    );
    await page.wait("document.body.innerText.includes('Continue')");
    const hidden =
      state === "onboard-install" ? "Install GitHub App" : "Connect GitHub";
    const hiddenFocus = await page.evaluate(
      `(()=>{const panel=document.getElementById('onboarding-step-2');if(!panel?.hidden||!panel.inert)return true;const e=[...panel.querySelectorAll('button,a')].find(e=>e.textContent.trim()===${JSON.stringify(hidden)});if(!e)return true;e.focus();return document.activeElement===e})()`,
    );
    equal(hiddenFocus, false, "Collapsed step must be unreachable by keyboard");
    const continueStep =
      "[...document.querySelectorAll('button')].find(e=>e.innerText.trim()==='Continue')";
    const avatar = await page.evaluate(
      `document.querySelector('[id="onboarding-step-1"] .rounded-full').getBoundingClientRect().width`,
    );
    equal(avatar, 32, "Account avatar must not shrink");
    await page.evaluate(`(${continueStep}).focus()`);
    await press(page, "Enter");
    await page.wait(
      "document.activeElement.getAttribute('aria-controls')==='onboarding-step-2'",
    );
    await bodyContains(page, "Step 2 of 2");
    await capture(page, name + "-github");
    await bodyContains(
      page,
      state === "onboard-install"
        ? "Install the GitHub App for repository access."
        : "Clone repositories, open PRs and push code.",
    );
    const after = await page.evaluate(
      `(()=>{const panel=document.getElementById('onboarding-step-1');if(!panel?.hidden||!panel.inert)return true;const e=${continueStep};if(!e)return true;e.focus();return document.activeElement===e})()`,
    );
    equal(
      after,
      false,
      "Previous collapsed Continue must not remain focusable",
    );
    assert.ok(
      await page.evaluate("document.documentElement.scrollWidth<=innerWidth"),
    );
  } else if (state.startsWith("feedback")) {
    const feedback =
      "[...document.querySelectorAll('[role=dialog]')].find(e=>e.querySelector('h2')?.innerText==='Send feedback')";
    const button = (label) =>
      `[...(${feedback}).querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(label)})`;
    const toggleSidebarShortcut = async () => {
      const key = {
        key: "b",
        code: "KeyB",
        modifiers: 2,
        windowsVirtualKeyCode: 66,
        nativeVirtualKeyCode: 66,
      };
      await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      await delay(250);
    };
    const openFeedback = async () => {
      await focus(page, '[aria-label="Open profile menu"]');
      await press(page, "Enter");
      await activate(
        page,
        "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='Feedback')",
      );
      await page.wait(`Boolean(${feedback})`);
      await delay(250);
    };
    await focus(page, '[data-sidebar="trigger"]');
    await press(page, "Enter");
    await page.wait(
      "document.querySelector('[aria-label=\"Open profile menu\"]')",
    );
    await openFeedback();
    await capture(page, name + "-feedback");
    const geometry = await page.evaluate(
      `(()=>{const d=${feedback},r=d.getBoundingClientRect(),footer=d.querySelector('[data-slot=dialog-footer]').getBoundingClientRect(),body=d.querySelector('form > div'),controls=[...d.querySelectorAll('button[aria-pressed]')].map(b=>b.getBoundingClientRect());return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,height:innerHeight,width:innerWidth,footerTop:footer.top,footerBottom:footer.bottom,formScroll:body.scrollHeight>body.clientHeight,selectionControls:controls.length,targetFits:controls.every(c=>c.width>=24&&c.height>=24&&c.left>=r.left&&c.right<=r.right),focusInside:d.contains(document.activeElement)}})()`,
    );
    assert.ok(
      geometry.top >= 0 &&
        geometry.bottom <= geometry.height &&
        geometry.left >= 0 &&
        geometry.right <= geometry.width &&
        geometry.footerTop >= geometry.top &&
        geometry.footerBottom <= geometry.bottom,
      "Feedback dialog and footer must remain within the viewport: " +
        JSON.stringify(geometry),
    );
    equal(
      geometry.selectionControls,
      7,
      "All seven choices expose pressed state",
    );
    assert.ok(geometry.targetFits, "All choice targets fit");
    assert.ok(geometry.focusInside, "Feedback owns focus");
    if (viewport.height <= 480)
      assert.ok(geometry.formScroll, "Short viewport scrolls form, not footer");
    await activate(page, button("Bug report"));
    await activate(page, button("Needs work"));
    equal(
      await page.evaluate(
        `[...(${feedback}).querySelectorAll('button[aria-pressed=true]')].map(b=>b.innerText.trim())`,
      ),
      ["Bug report", "Needs work"],
    );
    await focus(page, "#feedback-subject-input");
    await page.send("Input.insertText", { text: "Fixture subject" });
    await focus(page, "#feedback-details-textarea");
    await page.send("Input.insertText", {
      text: "Fixture feedback; no real submission.",
    });
    await activate(page, button("Send feedback"));
    await page.wait(
      "window.fixtureCalls.filter(c=>c[0]==='feedback-submit').length===1",
    );
    if (state !== "feedback") {
      equal(
        await page.evaluate(
          "window.fixtureCalls.find(c=>c[0]==='feedback-timeout-signal')?.[1]",
        ),
        true,
        "Timeout-bounded signal supplied to fetch",
      );
    } else {
      await bodyContains(page, "Sending...");
      assert.ok(
        await page.evaluate(
          `(()=>{const d=${feedback};return d.querySelector('form').getAttribute('aria-busy')==='true'&&[...d.querySelectorAll('form button,form input,form textarea')].every(e=>e.disabled)&&!d.querySelector('[data-slot=dialog-close]')})()`,
        ),
        "All pending edits and actions disabled; Close not offered during submission",
      );
      // A programmatic Enter/requestSubmit is not allowed to start a second POST.
      await page.evaluate(
        `(${feedback}).querySelector('form').requestSubmit()`,
      );
      await page.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: 4,
        y: 4,
        button: "left",
        clickCount: 1,
      });
      await page.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: 4,
        y: 4,
        button: "left",
        clickCount: 1,
      });
      await delay(250);
      assert.ok(
        await page.evaluate(`Boolean(${feedback})`),
        "Outside interaction must not dismiss pending feedback",
      );
      await press(page, "Escape");
      assert.ok(
        await page.evaluate(`Boolean(${feedback})`),
        "Escape must not dismiss pending feedback",
      );
      await toggleSidebarShortcut();
      assert.ok(
        await page.evaluate(`Boolean(${feedback})`),
        "Background sidebar shortcut must not unmount pending modal",
      );
      equal(
        await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='feedback-submit').length",
        ),
        1,
        "Pending submit cannot duplicate",
      );
      await page.evaluate("window.releaseFixtureFeedback()");
    }
    await page.wait(`!(${button("Send feedback")}).disabled`);
    const errorMessage =
      state === "feedback"
        ? "Could not send feedback. Try again."
        : "Delivery unconfirmed. You can retry.";
    await page.wait(
      `(${feedback}).querySelector('[role=alert]')?.innerText===${JSON.stringify(errorMessage)}`,
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='feedback-submit').length",
      ),
      1,
      "Failure or timeout must not auto-resubmit",
    );
    assert.ok(
      await page.evaluate(
        `(()=>{const d=${feedback},alert=d.querySelector('[role=alert]').getBoundingClientRect(),footer=d.querySelector('[data-slot=dialog-footer]').getBoundingClientRect();return alert.top>=d.getBoundingClientRect().top&&alert.bottom<=footer.top&&footer.bottom<=innerHeight})()`,
      ),
      "Inline retry error must not obscure Send action",
    );

    equal(
      await page.evaluate(
        "document.querySelector('#feedback-details-textarea').value",
      ),
      "Fixture feedback; no real submission.",
      "Failed request retains draft",
    );
    equal(
      await page.evaluate(
        "document.querySelector('#feedback-subject-input').value",
      ),
      "Fixture subject",
      "Failed request retains title",
    );
    await capture(page, name + "-retry");
    await activate(page, button("Send feedback"));
    await page.wait(
      "window.fixtureCalls.filter(c=>c[0]==='feedback-submit').length===2",
    );
    await page.evaluate("window.releaseFixtureFeedback()");
    await page.wait(`!(${feedback})`);
    await page.wait(
      "document.activeElement.getAttribute('aria-label')==='Open profile menu'",
    );
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='feedback-submit').map(c=>c[1])",
      ),
      Array.from({ length: 2 }, () => ({
        category: "bug",
        sentiment: "bad",
        title: "Fixture subject",
        message: "Fixture feedback; no real submission.",
      })),
      "Only the two expected mocked requests",
    );
    const retryKeys = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='feedback-idempotency-key').map(c=>c[1])",
    );
    equal(retryKeys.length, 2, "One key per request");
    assert.match(retryKeys[0], /^[0-9a-f-]{36}$/);
    equal(retryKeys[0], retryKeys[1], "Identical draft reuses the receipt key");
    await openFeedback();
    equal(
      await page.evaluate(
        "document.querySelector('#feedback-details-textarea').value",
      ),
      "",
      "Successful submit clears draft",
    );
    await page.wait(
      `Boolean((${feedback}).querySelector('[data-slot=dialog-close]'))`,
    );

    await press(page, "Escape");
    await page.wait(`!(${feedback})`);
    await page.wait(
      "document.activeElement.getAttribute('aria-label')==='Open profile menu'",
    );
    if (viewport.mobile) {
      await press(page, "Escape");
      await page.wait(
        "!document.querySelector('[data-slot=sidebar][data-mobile=true]')",
      );
      await page.wait(
        "document.activeElement.matches('[data-sidebar=trigger]')",
      );
      await toggleSidebarShortcut();
      await page.wait(
        "document.querySelector('[data-slot=sidebar][data-mobile=true]')",
      );
      await toggleSidebarShortcut();
      await page.wait(
        "!document.querySelector('[data-slot=sidebar][data-mobile=true]')",
      );
    } else {
      await toggleSidebarShortcut();
      await page.wait(
        "document.querySelector('[data-slot=sidebar][data-state=collapsed]')",
      );
      await toggleSidebarShortcut();
      await page.wait(
        "document.querySelector('[data-slot=sidebar][data-state=expanded]')",
      );
    }
    return { ...metrics, feedback: geometry };
  } else if (state.startsWith("branch")) {
    const trigger =
      "document.querySelector('[aria-label^=\"Select Git branch\"]')";
    await page.wait(trigger);
    await delay(200);
    if (state === "branch-default" || state === "branch-bounded") {
      assert.equal(
        await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='public-request'&&c[1].path==='/api/github/branches').length",
        ),
        0,
      );
    }
    const label = await page.evaluate(`${trigger}.innerText`);
    assert.ok(
      label.includes(
        state === "branch-default" || state === "branch-bounded"
          ? "develop"
          : "Default",
      ),
      "Branch picker must not guess main: " + label,
    );
    await activate(page, trigger);
    await page.wait(
      "document.querySelector('[placeholder=\"Search branches...\"]')",
    );
    await capture(page, name + "-branch");
    await page.wait(
      "window.fixtureCalls.some(c=>c[0]==='public-request'&&c[1].path==='/api/github/branches'&&c[1].limit==='50')",
    );

    if (state === "branch-default") {
      await focus(page, '[placeholder="Search branches..."]');
      await page.send("Input.insertText", { text: "impossible-fixture-query" });
      await bodyContains(page, "No matching branches");
      await press(page, "Escape");
      await page.wait(
        "!document.querySelector('[placeholder=\"Search branches...\"]')",
      );
      await activate(page, trigger);
      await page.wait(
        "document.querySelector('[placeholder=\"Search branches...\"]')",
      );
      await activate(
        page,
        "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='main')",
      );
      await page.wait(`${trigger}.innerText.includes("main")`);
      await page.wait(
        "!document.querySelector('[placeholder=\"Search branches...\"]')",
      );
      await page.wait(
        "document.activeElement.getAttribute('aria-label')?.startsWith('Select Git branch')",
      );
      await focus(page, ".sable-cmp-card textarea");
      await page.send("Input.insertText", { text: "Explicit branch fixture" });
      await press(page, "Enter");
      await page.wait(
        "window.fixtureCalls.some(c=>c[0]==='create-session'&&c[1].branch==='main')",
      );
    } else if (state === "branch-bounded") {
      await page.wait(`${trigger}.innerText.includes("trunk")`);
      await bodyContains(page, "Showing up to 50 branches");
      await focus(page, '[placeholder="Search branches..."]');
      await page.send("Input.insertText", { text: "substring" });
      await bodyContains(page, "feature/local-substring");
      await page.wait(
        "window.fixtureCalls.some(c=>c[0]==='public-request'&&c[1].query==='substring')",
      );
      await press(page, "Escape");
      await activate(page, trigger);
      await focus(page, '[placeholder="Search branches..."]');
      await page.send("Input.insertText", { text: "remote" });
      await bodyContains(page, "remote/beyond-cap");
      await activate(
        page,
        "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='remote/beyond-cap')",
      );
      await page.wait(`${trigger}.innerText.includes("remote/beyond-cap")`);
      const before = await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='public-request'&&c[1].query==='remote').length",
      );
      await delay(350);
      assert.equal(
        await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='public-request'&&c[1].query==='remote').length",
        ),
        before,
      );
      await activate(page, trigger);
      await focus(page, '[placeholder="Search branches..."]');
      await page.send("Input.insertText", { text: "slow" });
      await page.wait(
        "window.fixtureCalls.some(c=>c[0]==='public-request'&&c[1].query==='slow')",
      );
      await press(page, "Escape");
      await activate(
        page,
        "document.querySelector('[aria-label^=\"Select project for new chat\"]')",
      );
      await activate(
        page,
        "[...document.querySelectorAll('button')].find(b=>b.innerText.includes('second-repo'))",
      );
      await page.wait(`${trigger}.innerText.includes("release")`);
      await delay(1100);
      assert.ok(
        await page.evaluate(`${trigger}.innerText.includes("release")`),
        "Late old repo response cannot overwrite new repo default",
      );
      assert.equal(
        await page.evaluate(
          "window.fixtureCalls.filter(c=>c[0]==='create-session').length",
        ),
        0,
      );
    } else if (state === "branch-error") {
      await bodyContains(page, "Branches unavailable");
      await activate(
        page,
        "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='Retry')",
      );
      await page.wait(`${trigger}.innerText.includes("develop")`);
    } else {
      await bodyContains(page, "Loading branches...");
      await press(page, "Escape");
      await page.wait(
        "!document.querySelector('[placeholder=\"Search branches...\"]')",
      );
      await page.wait(
        "document.activeElement.getAttribute('aria-label')?.startsWith('Select Git branch')",
      );
      await focus(page, ".sable-cmp-card textarea");
      await page.send("Input.insertText", { text: "Default branch fixture" });
      await press(page, "Enter");
      await page.wait(
        "window.fixtureCalls.some(c=>c[0]==='create-session'&&!Object.hasOwn(c[1],'branch'))",
      );
    }
  } else {
    await bodyContains(page, "What do you want to build?");
    await page.wait("document.querySelector('.sable-cmp-card textarea')");
    const createCount = await page.evaluate(
      "window.fixtureCalls.filter(c=>c[0]==='create-session').length",
    );
    equal(createCount, 0, "Empty chat must not create a session");
    await focus(page, '[data-sidebar="trigger"]');
    await press(page, "Enter");
    await bodyContains(page, "No chats yet");
    await delay(350);
    await capture(page, name + "-sidebar");
    if (viewport.mobile) {
      await press(page, "Escape");
      await page.wait(
        "!document.querySelector('[data-slot=sidebar][data-mobile=true]')",
      );
      await page.wait(
        "document.activeElement.matches('[data-sidebar=trigger]')",
      );
      await focus(page, '[data-sidebar="trigger"]');
      await press(page, "Enter");
      await bodyContains(page, "No chats yet");
      await page.wait(
        "document.querySelector('[data-slot=sidebar][data-mobile=true] > button')",
      );
      const closeSize = await page.evaluate(
        `document.querySelector('[data-slot=sidebar][data-mobile=true] > button').getBoundingClientRect().width`,
      );
      assert.ok(closeSize >= 24, "Mobile Close action must be touchable");
      await activate(
        page,
        "document.querySelector('[data-slot=sidebar][data-mobile=true] > button')",
      );
      await page.wait(
        "!document.querySelector('[data-slot=sidebar][data-mobile=true]')",
      );
      await page.wait(
        "document.activeElement.matches('[data-sidebar=trigger]')",
      );
      await press(page, "Enter");
      await bodyContains(page, "No chats yet");
      await activate(
        page,
        "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='New chat')",
      );
      await page.wait(
        "!document.querySelector('[data-slot=sidebar][data-mobile=true]')",
      );
    } else {
      await activate(
        page,
        "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='New chat')",
      );
    }
    equal(
      await page.evaluate(
        "window.fixtureCalls.filter(c=>c[0]==='create-session').length",
      ),
      0,
      "Sidebar New chat must remain lazy",
    );
    await focus(page, ".sable-cmp-card textarea");
    await page.send("Input.insertText", { text: "Fixture prompt" });
    await press(page, "Enter");
    await page.wait(
      "window.fixtureCalls.filter(c=>c[0]==='create-session').length===1",
    );
  }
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
  for (const [viewport, layout] of [
    [
      {
        name: "desktop1300",
        width: 1300,
        height: 900,
        mobile: false,
        panelWidth: "100%",
      },
      "full",
    ],
    [
      {
        name: "desktop1440",
        width: 1440,
        height: 900,
        mobile: false,
        panelWidth: "100%",
      },
      "sidebar",
    ],
    [
      {
        name: "desktop1440",
        width: 1440,
        height: 900,
        mobile: false,
        panelWidth: "100%",
      },
      "split",
    ],
    [
      {
        name: "desktop1920",
        width: 1920,
        height: 1080,
        mobile: false,
        panelWidth: "100%",
      },
      "split",
    ],
    [viewports[1], "mobile"],
  ])
    for (const theme of ["light", "dark"])
      for (const phase of ["before", "after"])
        await runCase(
          origin,
          "reading-layout",
          viewport,
          theme,
          phase + "-" + layout,
          readingLayoutCheck,
        );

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
  for (const viewport of [
    ...viewports,
    {
      name: "tablet900",
      width: 900,
      height: 800,
      mobile: true,
      panelWidth: "100%",
    },
    {
      name: "tablet1023",
      width: 1023,
      height: 800,
      mobile: false,
      panelWidth: "100%",
    },
  ]) {
    await runCase(
      origin,
      "usage-check",
      viewport,
      "light",
      "workspace-header",
      workspaceHeaderCheck,
    );
  }
  for (const viewport of viewports) {
    for (const theme of ["light", "dark"]) {
      await runCase(
        origin,
        "usage-check",
        viewport,
        theme,
        "header-rename",
        headerRenameCheck,
      );
      for (const state of ["repair-transport-idle", "repair-billing-busy"]) {
        await runCase(
          origin,
          "usage-check",
          viewport,
          theme,
          state,
          usageCheckRepair,
        );
      }
      for (const state of [
        "offline-usage-idle",
        "offline-usage-busy",
        "offline-usage-hard",
      ]) {
        await runCase(
          origin,
          "usage-check",
          viewport,
          theme,
          state,
          offlineUsageCheck,
        );
      }
      await runCase(
        origin,
        "sidebar-row",
        viewport,
        theme,
        "repair-share",
        shareRepair,
      );
    }
  }
  for (const viewport of viewports)
    for (const theme of ["light", "dark"])
      for (const state of [
        "offline-composer-send",
        "offline-composer-queue",
        "offline-composer-inbox",
        "offline-composer-shell",
        "offline-composer-stop",
      ])
        await runCase(
          origin,
          "composer",
          viewport,
          theme,
          state,
          offlineComposerCheck,
        );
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
  for (const viewport of hubViewports) {
    for (const [surface, check] of [
      ["review", reviewCheck],
      ["automation", automationCheck],
    ]) {
      for (const state of ["active", "denied", "empty", "error", "stale"]) {
        // Heavy form and permission interactions at every width; the other
        // states run at the narrowest mobile and largest desktop.
        if (
          !["active", "denied"].includes(state) &&
          ![320, 1440].includes(viewport.width)
        )
          continue;
        await runCase(
          origin,
          surface,
          viewport,
          viewport.width === 375 || viewport.width === 1440 ? "dark" : "light",
          state,
          check,
        );
      }
    }
  }
  for (const viewport of [
    viewports[0],
    {
      name: "desktop1440",
      width: 1440,
      height: 900,
      mobile: false,
      panelWidth: "896px",
    },
  ])
    for (const theme of ["light", "dark"])
      for (const state of [
        "reserved-live",
        "reserved-idle",
        "reserved-awaiting",
        "reserved-error",
        "waiting",
        "waiting-error",
        "waiting-error-away",
        "uncertain",
        "uncertain-error",
        "uncertain-readonly-hook",
        "limits",
        "readonly-limits",
        "unowned-limits",
        "terminal-stops",
        "readonly-terminal-stops",
        "recovery",
        "readonly-recovery",
        "transport",
        "reconnecting",
        "gate",
      ])
        await runCase(
          origin,
          "chat-notices",
          viewport,
          theme,
          state,
          chatNoticesCheck,
        );
  for (const viewport of viewports)
    for (const theme of ["light", "dark"])
      for (const state of [
        "cost-footer-short",
        "cost-footer-today",
        "cost-footer-large",
        "cost-footer-tokens",
        "cost-footer-zero",
        "cost-footer-estimated",
        "cost-footer-no-breakdown",
      ])
        await runCase(
          origin,
          "transcript",
          viewport,
          theme,
          state,
          costFooterCheck,
        );
  for (const viewport of viewports)
    for (const theme of ["light", "dark"])
      for (const state of [
        "managed-parity-interactive",
        "managed-parity-review",
        "managed-parity-automation",
        "managed-parity-unprojected",
        "managed-parity-readonly-github",
      ])
        await runCase(
          origin,
          "transcript",
          viewport,
          theme,
          state,
          managedParityCheck,
        );
  for (const viewport of [viewports[0], viewports[2]])
    for (const theme of ["light", "dark"])
      await runCase(
        origin,
        "transcript",
        viewport,
        theme,
        "web-search-image-mode",
        webSearchImageCheck,
      );
  for (const viewport of [viewports[0], viewports[2]])
    for (const theme of ["light", "dark"]) {
      for (const state of [
        "idle",
        "active",
        "failed",
        "readonly",
        "queued",
        "awaiting",
        "reconnect",
      ])
        await runCase(
          origin,
          "transcript",
          viewport,
          theme,
          state,
          transcriptCheck,
        );
      await runCase(
        origin,
        "sidebar-row",
        viewport,
        theme,
        "pending",
        sidebarRowCheck,
      );
    }

  for (const viewport of viewports)
    for (const theme of ["light", "dark"])
      await runCase(
        origin,
        "context-switch",
        viewport,
        theme,
        "switch-model",
        contextSwitchCheck,
      );
  for (const viewport of extraWorkViewports)
    for (const theme of ["light", "dark"])
      for (const state of [
        "compact-local-clean",
        "compact-local-unstarted",
        "compact-local-changed",
        "compact-local-stale",
        "compact-local-error",
        "compact-local-loading",
      ])
        await runCase(
          origin,
          "workspace-extra",
          viewport,
          theme,
          state,
          workspaceCompactCheck,
        );
  for (const viewport of extraWorkViewports)
    for (const theme of ["light", "dark"]) {
      for (const state of [
        "rail-key",
        "files-key",
        "terminal-ime",
        "browser-ime",
        "tasks-long",
        "tasks-empty",
        "offline",
        "loading",
        "stale",
        "current",
        "diff-error",
        "diff-loading",
        "diff-stale",
        "diff-clean",
        "diff-stale-empty",
      ]) {
        if (
          ![
            "files-key",
            "terminal-ime",
            "browser-ime",
            "tasks-long",
            "tasks-empty",
            "rail-key",
          ].includes(state) &&
          !(
            viewport.name === "mobile320" ||
            viewport.name === "desktop1440" ||
            (state.startsWith("diff-") && viewport.name === "split390")
          )
        )
          continue;
        await runCase(
          origin,
          "workspace-extra",
          viewport,
          theme,
          state,
          workspaceExtraCheck,
        );
      }
    }
  for (const viewport of [extraWorkViewports[0], extraWorkViewports[3]])
    for (const theme of ["light", "dark"])
      for (const state of [
        "preview-lifecycle-idle",
        "preview-lifecycle-error",
        "preview-lifecycle-first-idle",
        "preview-lifecycle-external",
        "preview-lifecycle-hook-identity",
        "preview-lifecycle-hook-command",
      ])
        await runCase(
          origin,
          "workspace-extra",
          viewport,
          theme,
          state,
          workspaceExtraCheck,
        );
  for (const viewport of publicViewports)
    for (const theme of ["light", "dark"])
      for (const state of [
        "landing",
        "landing-ngn",
        "login",
        "login-pricing",
        "onboard",
        "onboard-install",
        "branch-default",
        "branch-bounded",
        "branch-error",
        "branch-loading",
        "new-empty",
      ])
        await runCase(origin, "public-ui", viewport, theme, state, publicCheck);
  for (const viewport of publicViewports)
    for (const theme of ["light", "dark"])
      await runCase(
        origin,
        "public-ui",
        viewport,
        theme,
        "sidebar-balance",
        sidebarBalanceCheck,
      );
  for (const viewport of publicViewports)
    for (const theme of ["light", "dark"])
      for (const state of [
        "review-draft-loaded",
        "review-draft-pending",
        "review-draft-aba",
        "review-draft-unverified",
        "review-draft-mismatch",
        "review-draft-leave",
        "review-draft-url-prefill",
        "review-draft-same-selection",
        "review-draft-canonical-equivalent",
      ])
        await runCase(
          origin,
          "public-ui",
          viewport,
          theme,
          state,
          reviewDraftCheck,
        );
  for (const viewport of publicViewports)
    for (const theme of ["light", "dark"])
      for (const state of [
        "new-save-success",
        "new-save-failure",
        "new-save-navigation",
        "new-save-return-navigation",
        "new-save-opening-navigation",
        "new-save-child",
        "new-save-viewer-switch",
        "new-save-viewer-aba",
        "new-save-viewer-unverified",
      ])
        await runCase(
          origin,
          "public-ui",
          viewport,
          theme,
          state,
          newChatSaveCheck,
        );
  for (const viewport of [
    {
      name: "short320",
      width: 320,
      height: 480,
      mobile: true,
      panelWidth: "100%",
    },
    {
      name: "landscape",
      width: 667,
      height: 375,
      mobile: true,
      panelWidth: "100%",
    },
    ...publicViewports,
  ])
    for (const theme of ["light", "dark"])
      await runCase(
        origin,
        "public-ui",
        viewport,
        theme,
        "feedback",
        publicCheck,
      );
  for (const state of ["feedback-timeout", "feedback-network"])
    await runCase(
      origin,
      "public-ui",
      {
        name: "short320",
        width: 320,
        height: 480,
        mobile: true,
        panelWidth: "100%",
      },
      "dark",
      state,
      publicCheck,
    );
  for (const viewport of [
    ...viewports,
    {
      name: "desktop1440",
      width: 1440,
      height: 900,
      mobile: false,
      panelWidth: "100%",
    },
  ])
    for (const theme of ["light", "dark"])
      await runCase(
        origin,
        "composer",
        viewport,
        theme,
        "text-selector",
        textSelectorCheck,
      );
  for (const viewport of [viewports[0], viewports[2]])
    for (const theme of ["light", "dark"])
      for (const state of [
        "credit-notice",
        "credit-notice-effort",
        "credit-notice-auth",
        "credit-notice-usage-retry",
        "credit-notice-quote-freshness",
      ])
        await runCase(
          origin,
          "credit-notice",
          viewport,
          theme,
          state,
          state === "credit-notice-quote-freshness"
            ? creditNoticeQuoteFreshnessCheck
            : state === "credit-notice-usage-retry"
              ? creditNoticeUsageRetryCheck
              : state === "credit-notice-auth"
                ? creditNoticeAuthCheck
                : creditNoticeCheck,
        );
  for (const viewport of [
    viewports[0],
    {
      name: "desktop1440",
      width: 1440,
      height: 900,
      mobile: false,
      panelWidth: "100%",
    },
  ])
    for (const theme of ["light", "dark"])
      for (const state of ["ngn", "usd"])
        await runCase(
          origin,
          "upgrade-quote",
          viewport,
          theme,
          state,
          upgradeQuoteCheck,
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
  await rm(work, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}
