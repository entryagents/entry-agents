import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const tmp = await mkdtemp(join(tmpdir(), "entry-passive-recovery-"));
const dir = tmp;
const webRoot = resolve(import.meta.dirname, "../..");
const built = spawnSync(
  process.env.BUN || "bun",
  [join(import.meta.dirname, "passive-recovery-build.mjs"), dir],
  { cwd: webRoot, stdio: "inherit" },
);
assert.equal(built.status, 0);
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (
    req.method !== "GET" ||
    !["/", "/index.html", "/passive-recovery-fixture.js"].includes(pathname)
  ) {
    res.writeHead(404).end();
    return;
  }
  const path =
    pathname === "/passive-recovery-fixture.js"
      ? "passive-recovery-fixture.js"
      : "index.html";
  res
    .writeHead(200, {
      "Content-Type": path.endsWith(".js") ? "text/javascript" : "text/html",
      "Content-Security-Policy":
        "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
    })
    .end(await readFile(join(dir, path)));
});
await new Promise((resolve, reject) =>
  server.listen(0, "127.0.0.1", resolve).on("error", reject),
);
const browser = await launchChrome(join(tmp, "profile"));

try {
  for (const mode of [
    "scope",
    "scope-aba",
    "session",
    "run",
    "error",
    "owner",
    "http",
    "guard",
    "reject",
    "stale",
    "streaming",
  ]) {
    const page = await createPage(
      browser,
      "http://127.0.0.1:" + server.address().port,
      { width: 800, height: 600, mobile: false },
    );
    try {
      await page.navigate("/?mode=" + mode);
      await page.wait("window.fixture");
      const tick = async (ms = 2500) => {
        await page.evaluate("fixture.tick(" + ms + ")");
        await new Promise((resolve) => setTimeout(resolve, 80));
      };
      if (mode === "error" || mode === "owner") {
        await tick();
        await tick();
        await page.wait("fixture.applied.length===1");
        await tick(10000);
        const count = await page.evaluate("fixture.applied.length");
        assert.equal(count, 1);
        if (mode === "owner") {
          await page.evaluate("fixture.settle()");
          await tick();
          await page.wait("fixture.applied.length===2");
          await tick(10000);
          assert.equal(await page.evaluate("fixture.applied.length"), 2);
        }
      } else if (
        ["http", "guard", "reject", "stale", "streaming"].includes(mode)
      ) {
        await tick();
        await page.wait("fixture.calls.length===1");
        await page.evaluate("fixture.rev(2)");
        await tick();
        await page.wait("fixture.attempts.length===1");
        assert.equal(await page.evaluate("fixture.applied.length"), 0);
        await tick(5000);
        assert.equal(await page.evaluate("fixture.attempts.length"), 1);
        await tick(5000);
        await page.wait("fixture.applied.length===1");
        await tick(10000);
        assert.equal(await page.evaluate("fixture.attempts.length"), 2);
      } else {
        await tick();
        await page.wait("fixture.calls.length===1");
        await page.evaluate("fixture.rev(2);fixture.hold()");
        await tick();
        await page.wait("fixture.held()");
        await page.evaluate(
          mode === "scope" || mode === "scope-aba"
            ? "fixture.scope()"
            : mode === "session"
              ? "fixture.session()"
              : "fixture.run()",
        );
        if (mode === "scope" || mode === "scope-aba")
          await page.wait("document.querySelector('#scope').textContent==='B'");
        if (mode === "scope-aba") {
          await page.evaluate("fixture.back()");
          await page.wait("document.querySelector('#scope').textContent==='A'");
        }
        if (mode === "session")
          await page.wait(
            "document.querySelector('#scope-session').textContent==='session-B'",
          );
        await page.evaluate("fixture.release()");
        await new Promise((resolve) => setTimeout(resolve, 100));
        const count = await page.evaluate("fixture.applied.length");
        assert.equal(count, 0);
      }
      console.log("PASS", mode);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
  server.close();
  await rm(tmp, { recursive: true, force: true });
}
