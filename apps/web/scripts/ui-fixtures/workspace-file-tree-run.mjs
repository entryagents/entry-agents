import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const work = await mkdtemp(join(tmpdir(), "entry-file-tree-"));
const webRoot = resolve(import.meta.dirname, "../..");
let browser, server;
try {
  const built = spawnSync(
    process.env.BUN || "bun",
    [join(import.meta.dirname, "build.mjs"), work],
    { cwd: webRoot, stdio: "inherit" },
  );
  assert.equal(built.status, 0);
  const mime = {
    "index.html": "text/html",
    "global.css": "text/css",
    "fixture.js": "text/javascript",
    "fixture.css": "text/css",
  };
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
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await launchChrome(join(work, "profile"));
  const widths = process.argv.includes("--baseline") ? [320] : [320, 375, 1440];
  const states = process.argv.includes("--keyboard")
    ? ["large"]
    : process.argv.includes("--baseline")
      ? ["error"]
      : ["error", "malformed", "empty", "inactive", "held", "ready", "large"];
  for (const width of widths)
    for (const state of states) {
      const page = await createPage(browser, origin, {
        width,
        height: 740,
        mobile: width < 600,
      });
      try {
        await page.navigate("/index.html?surface=file-tree&state=" + state);
        await page.wait('document.querySelector("[data-tree-fixture]")');
        if (state === "large") {
          await page.wait(
            'document.querySelectorAll("[role=treeitem]").length===250',
          );
          await page.evaluate(
            'document.querySelector("[aria-label=\\\"Filter workspace files\\\"]").focus()',
          );
          await page.key("ArrowDown");
          await page.wait(
            'document.activeElement.getAttribute("data-key")?.startsWith("file-0000")',
          );
          await page.key("End");
          await page.wait(
            'document.activeElement.getAttribute("data-key")?.startsWith("file-0249")',
          );
          const focus = await page.evaluate(
            'document.activeElement.getAttribute("data-key")',
          );
          assert.ok(
            focus?.startsWith("file-0249"),
            "End must focus last mounted row; not a hidden unrendered row",
          );
          await page.key("ArrowDown");
          await page.wait(
            'document.activeElement.getAttribute("data-key")?.startsWith("file-0250")',
          );
          assert.equal(
            await page.evaluate(
              'document.querySelectorAll("[role=treeitem]").length',
            ),
            300,
          );
          await page.key("End");
          await page.wait(
            'document.activeElement.getAttribute("data-key")?.startsWith("file-0299")',
          );
          await page.key("Enter");
          await page.wait(
            'document.querySelector("[role=tab][aria-selected=true]")?.getAttribute("aria-label")?.startsWith("file-0299")',
          );
        } else if (state === "inactive") {
          await page.wait(
            'document.body.innerText.includes("Workspace not active yet")',
          );
          assert.equal(
            (await page.evaluate("window.fixtureFileTreeCalls")).filter(
              (path) => path.startsWith("/api/sessions/fixture-session/files"),
            ).length,
            0,
          );
        } else if (state === "empty") {
          await page.wait(
            'document.body.innerText.includes("No repository files listed")',
          );
        } else if (state === "held") {
          await page.wait(
            'document.body.innerText.includes("Reading the folder")',
          );
          assert.ok(
            !(await page.evaluate('document.body.innerText.includes("empty")')),
          );
          await page.evaluate('window.fixtureTreeMode("ready")');
          await page.wait('document.body.innerText.includes("README.md")');
        } else if (state === "error" || state === "malformed") {
          // Wait for the actual GET to settle, then check absence of false empty states.
          await page.wait("window.fixtureFileTreeCalls.length>0");
          await page.evaluate("new Promise(resolve=>setTimeout(resolve,250))");
          const text = await page.evaluate("document.body.innerText");
          assert.ok(
            text.includes("Could not load files"),
            "Unknown/failed list must not appear empty: " + text,
          );
          assert.ok(!text.includes("This folder is empty"));
          await page.evaluate(
            'window.fixtureTreeMode("ready");document.querySelector("[aria-label=\\\"Refresh files\\\"]").focus()',
          );
          await page.key("Enter");
          await page.wait('document.body.innerText.includes("README.md")');
        } else {
          await page.wait('document.body.innerText.includes("README.md")');
          await page.evaluate(
            '[...document.querySelectorAll("input")].find(e=>e.getAttribute("aria-label")==="Filter workspace files").focus()',
          );
          await page.send("Input.insertText", { text: "old" });
          await page.wait(
            '!document.body.innerText.includes("README.md")&&document.body.innerText.includes("old.md")',
          );
          await page.evaluate(
            'window.fixtureTreeMode("held");const refresh=[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="Refresh files");refresh.click();refresh.click()',
          );
          await page.wait(
            'window.fixtureFileTreeCalls.filter(x=>x==="/api/sessions/fixture-session/files").length===2',
          );
          assert.ok(
            await page.evaluate(
              '[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="Refresh files").disabled',
            ),
          );
          await page.evaluate('window.fixtureTreeMode("error")');
          await page.wait(
            'document.body.innerText.includes("Showing last loaded files")',
          );
          assert.equal(
            await page.evaluate(
              'window.fixtureFileTreeCalls.filter(x=>x==="/api/sessions/fixture-session/files").length',
            ),
            2,
          );
          assert.ok(
            await page.evaluate('document.body.innerText.includes("old.md")'),
          );
          assert.equal(
            await page.evaluate(
              '[...document.querySelectorAll("input")].find(e=>e.getAttribute("aria-label")==="Filter workspace files").value',
            ),
            "old",
          );
          await page.wait(
            '!([...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="Refresh files").disabled)',
          );
          await page.evaluate(
            'window.fixtureTreeMode("updated");[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="Refresh files").focus()',
          );
          await page.key("Enter");
          await page.wait(
            'document.body.innerText.includes("Nothing matches this filter")&&!document.body.innerText.includes("Showing last loaded files")',
          );
          await page.evaluate(
            '[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="Clear filter").focus()',
          );
          await page.key("Enter");
          await page.wait(
            'document.body.innerText.includes("new.md")&&!document.body.innerText.includes("old.md")',
          );
        }
        assert.ok(
          await page.evaluate(
            "document.documentElement.scrollWidth<=innerWidth",
          ),
        );
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        assert.equal(page.blockedOrigins.length, 0);
        console.log(JSON.stringify({ width, state, result: "PASS" }));
      } finally {
        await page.close();
      }
    }
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(work, { recursive: true, force: true });
}
