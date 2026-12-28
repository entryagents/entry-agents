import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const work = await mkdtemp(join(tmpdir(), "entry-file-preview-"));
const webRoot = resolve(import.meta.dirname, "../..");
let browser, server;
try {
  const built = spawnSync(
    process.env.BUN || "bun",
    [join(import.meta.dirname, "file-preview-build.mjs"), work],
    { cwd: webRoot, stdio: "inherit" },
  );
  assert.equal(built.status, 0);
  const mime = {
    "index.html": "text/html",
    "global.css": "text/css",
    "file-preview-fixture.js": "text/javascript",
    "file-preview-fixture.css": "text/css",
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
  const widths = [320, 375, 1440];
  for (const width of widths)
    for (const surface of ["main", "rail"]) {
      const page = await createPage(browser, origin, {
        width,
        height: 740,
        mobile: width < 600,
      });
      try {
        await page.navigate("/index.html?surface=" + surface);
        if (surface === "main")
          await page.evaluate(
            '[...document.querySelectorAll("button")].find(b=>b.textContent==="File A").click()',
          );
        await page.wait(
          'document.querySelector("[data-file-preview]").innerText.includes("Preview")',
        );
        await page.evaluate(
          '[...document.querySelectorAll("button")].find(b=>b.textContent==="File B").click()',
        );
        await page.wait("window.fixturePending()");
        const pending = await page.evaluate(
          '(()=>{const p=document.querySelector("[data-file-preview]");const copy=p.querySelector("[aria-label=\\\"Copy file content\\\"]");return {text:p.innerText,copy:copy?copy.disabled:null,overflow:p.scrollWidth>p.clientWidth || document.documentElement.scrollWidth>innerWidth}})()',
        );
        assert.ok(
          !pending.text.includes("FIRST FILE CONTENT"),
          "Previous file content must never appear under new filename",
        );
        assert.ok(
          !pending.text.includes("Preview"),
          "Old preview controls must not survive path switch",
        );
        if (surface === "main")
          assert.equal(
            pending.copy,
            true,
            "Previous file copy must be blocked while current file is loading",
          );
        assert.ok(!pending.overflow, "Long file names must not overflow");
        await page.evaluate('window.fixtureResolve("error")');
        await page.wait(
          'document.querySelector("[data-file-preview]").innerText.includes("Could not load this file")',
        );
        const unavailable = await page.evaluate(
          '(()=>{const p=document.querySelector("[data-file-preview]");return {text:p.innerText,retry:[...p.querySelectorAll("button")].some(b=>b.textContent.trim()==="Retry")}})()',
        );
        assert.ok(!unavailable.text.includes("FIRST FILE CONTENT"));
        assert.ok(unavailable.retry);
        // A mismatched successful receipt is unavailable too; it must not enable content controls.
        await page.evaluate(
          'window.fixtureResolve("mismatch");[...document.querySelectorAll("[data-file-preview] button")].find(b=>b.textContent.trim()==="Retry").focus()',
        );
        await page.key("Enter");
        await page.wait(
          'window.fixtureCalls.filter(x=>x.path.endsWith("second.md")).length===2',
        );
        await page.wait(
          'document.querySelector("[data-file-preview]").innerText.includes("Could not load this file")',
        );
        assert.ok(
          !(await page.evaluate(
            'document.querySelector("[data-file-preview]").innerText.includes("Preview")',
          )),
        );
        await page.wait(
          '[...document.querySelectorAll("[data-file-preview] button")].some(b=>b.textContent.trim()==="Retry"&&!b.disabled)',
        );
        await page.evaluate(
          'window.fixtureResolve("ready");[...document.querySelectorAll("[data-file-preview] button")].find(b=>b.textContent.trim()==="Retry").focus()',
        );
        await page.key("Enter");
        await page.wait(
          'document.querySelector("[data-file-preview]").innerText.includes("Preview")',
        );
        const copyLabel =
          surface === "main" ? "Copy file content" : "Copy path";
        await page.evaluate(
          'window.fixtureClipboardDeny(true);[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")===' +
            JSON.stringify(copyLabel) +
            ").click()",
        );
        await page.evaluate("new Promise(r=>setTimeout(r,100))");
        assert.deepEqual(await page.evaluate("window.fixtureClipboard"), []);
        assert.ok(
          await page.evaluate(
            '!([...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")===' +
              JSON.stringify(copyLabel) +
              ').querySelector("svg.lucide-check"))',
          ),
        );
        await page.evaluate("window.fixtureClipboardDeny(false)");
        if (surface === "main") {
          await page.evaluate(
            '[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="Copy file content").click()',
          );
          await page.wait(
            'window.fixtureClipboard.includes("SECOND FILE CONTENT")',
          );
          assert.deepEqual(await page.evaluate("window.fixtureClipboard"), [
            "SECOND FILE CONTENT",
          ]);
        } else {
          await page.evaluate(
            '[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="Copy path").click()',
          );
          await page.wait(
            '[...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="Copy path").title==="Copied"',
          );
          assert.match(
            (await page.evaluate("window.fixtureClipboard"))[0],
            /second\.md$/,
          );
          await page.evaluate('document.querySelector(".fp").focus()');
          await page.key("Escape");
          await page.wait(
            'document.querySelector(".fp-crumb-last").textContent==="first.md"',
          );
        }
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        assert.equal(page.blockedOrigins.length, 0);
        console.log(
          JSON.stringify({
            width,
            surface,
            pending,
            unavailable,
            result: "PASS",
          }),
        );
      } catch (error) {
        console.error(
          "fixture",
          { width, surface },
          await page.evaluate("document.body.innerText"),
          await page.evaluate("window.fixtureCalls"),
          page.errors,
        );
        throw error;
      } finally {
        await page.close();
      }
    }
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(work, { recursive: true, force: true });
}
