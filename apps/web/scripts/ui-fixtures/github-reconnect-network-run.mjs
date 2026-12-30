import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createPage, launchChrome } from "./chromium.mjs";

const baseline = process.argv.includes("--baseline");
const identityOnly = process.argv.includes("--identity-only");
const tmp = await mkdtemp(join(tmpdir(), "entry-reconnect-network-"));
const calls = [];
let browser,
  holdViewer = null,
  identity = "linked",
  server,
  viewerId = "synthetic";
const delayed = new Map();
const statusReceipts = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  const built = spawnSync(
    process.env.BUN || "bun",
    [join(import.meta.dirname, "github-reconnect-network-build.mjs"), tmp],
    {
      cwd: resolve(import.meta.dirname, "../.."),
      stdio: "inherit",
    },
  );
  assert.equal(built.status, 0);
  server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (req.method !== "GET") return res.writeHead(403).end();
    if (path === "/api/auth/info" || path === "/api/github/connection-status") {
      calls.push(path);
      const user =
        identity === "unauthed"
          ? undefined
          : { id: viewerId, username: "fixture" };
      const body =
        path === "/api/auth/info"
          ? { user, hasGitHub: identity === "linked" }
          : {
              userId: viewerId === "wrong-receipt" ? "synthetic" : viewerId,
              status:
                viewerId === "connected-viewer"
                  ? "connected"
                  : "reconnect_required",
              reason:
                viewerId === "connected-viewer"
                  ? null
                  : viewerId === "synthetic"
                    ? "token_unavailable"
                    : "sync_auth_failed",
              hasInstallations: true,
            };
      if (path === "/api/github/connection-status") {
        statusReceipts.push(viewerId);
        if (holdViewer === viewerId) {
          const held = viewerId;
          await new Promise((resolve) => delayed.set(held, resolve));
          delayed.delete(held);
        }
      }
      return res
        .writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-store",
        })
        .end(JSON.stringify(body));
    }
    const file =
      path === "/" || path === "/index.html"
        ? "index.html"
        : path === "/github-reconnect-network-fixture.js" ||
            /^\/chunk-[\w-]+\.js$/.test(path)
          ? path.slice(1)
          : null;
    if (!file) return res.writeHead(404).end();
    res
      .writeHead(200, {
        "Content-Type": file.endsWith(".js") ? "text/javascript" : "text/html",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "connect-src 'self';frame-src 'none';object-src 'none';base-uri 'none'",
      })
      .end(await readFile(join(tmp, file)));
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  const origin = "http://127.0.0.1:" + server.address().port;
  browser = await launchChrome(join(tmp, "profile"));
  const cases = [
    { path: "/", identity: "unauthed" },
    { path: "/", identity: "linked" },
    { path: "/pricing", identity: "linked", consumer: true },
    { path: "/settings/billing", identity: "linked" },
    { path: "/automations", identity: "linked" },
    { path: "/settings/accounts", identity: "linked", accounts: true },
    { path: "/chats", identity: "linked", reconnect: true },
    { path: "/sessions/fixture", identity: "linked", reconnect: true },
    { path: "/chats/fixture", identity: "unlinked" },
    { path: "/chats/fixture", identity: "unauthed" },
    { path: "/settings/billing", identity: "linked", navigate: true },
  ];
  for (const c of identityOnly ? [] : cases) {
    identity = c.identity;
    viewerId = "synthetic";
    calls.length = 0;
    const page = await createPage(browser, origin, {
      width: 375,
      height: 812,
      mobile: true,
    });
    try {
      await page.send("Network.enable");
      await page.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 300,
        downloadThroughput: 100 * 1024,
        uploadThroughput: 50 * 1024,
        connectionType: "cellular3g",
      });
      await page.navigate("/index.html?path=" + encodeURIComponent(c.path));
      await page.wait(
        "document.querySelector('#path')?.textContent===" +
          JSON.stringify(c.path),
        12000,
      );
      const expectedAuth =
        baseline ||
        c.consumer ||
        c.accounts ||
        c.path.startsWith("/chats") ||
        c.path.startsWith("/sessions");
      const expectedStatus =
        c.identity === "linked" && (baseline || c.accounts || c.reconnect);
      const needsPrompt =
        c.path.startsWith("/chats") || c.path.startsWith("/sessions");
      if (c.reconnect) {
        await page.wait("document.querySelector('[role=dialog]')", 12000);
      }
      // Allow the throttled optional module and API to settle before
      // asserting exact request counts, including for unauthenticated routes.
      await wait(2200);
      const gateCalls = calls.slice();
      if (!baseline)
        assert.equal(
          await page.evaluate(
            "performance.getEntriesByType('resource').some(e=>e.name.includes('/chunk-github-reconnect-prompt-'))",
          ),
          needsPrompt,
        );
      assert.equal(
        gateCalls.filter((x) => x === "/api/auth/info").length,
        expectedAuth ? 1 : 0,
      );
      assert.equal(
        gateCalls.filter((x) => x === "/api/github/connection-status").length,
        expectedStatus ? 1 : 0,
      );
      assert.equal(
        await page.evaluate("Boolean(document.querySelector('[role=dialog]'))"),
        Boolean(c.reconnect),
      );
      if (c.accounts)
        assert.equal(
          await page.evaluate(
            "document.querySelector('#accounts-consumer').textContent",
          ),
          "true",
        );
      if (c.consumer)
        assert.equal(
          await page.evaluate(
            "document.querySelector('#auth-consumer').textContent",
          ),
          "true",
        );
      if (c.navigate) {
        await page.evaluate("document.querySelector('#chat').click()");
        await page.wait("document.querySelector('[role=dialog]')", 12000);
        await page.evaluate(
          "[...document.querySelectorAll('button')].find(b=>b.textContent==='Not now').click()",
        );
        await page.wait("!document.querySelector('[role=dialog]')");
        await page.evaluate("document.querySelector('#billing').click()");
        await page.wait(
          "document.querySelector('#path').textContent==='/settings/billing'",
        );
        await page.evaluate("document.querySelector('#session').click()");
        await page.wait("document.querySelector('[role=dialog]')", 12000);
      }
      assert.deepEqual(page.errors, []);
      assert.deepEqual(page.blockedOrigins, []);
      console.log(
        JSON.stringify({
          path: c.path,
          identity: c.identity,
          initial: gateCalls,
          afterNavigation: c.navigate ? calls.slice() : undefined,
          throttle: "300ms/100KiBps",
        }),
      );
    } finally {
      await page.close();
    }
  }
  if (!baseline) {
    identity = "linked";
    viewerId = "synthetic";
    statusReceipts.length = 0;
    const page = await createPage(browser, origin, {
      width: 375,
      height: 812,
      mobile: true,
    });
    try {
      await page.send("Network.enable");
      await page.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 300,
        downloadThroughput: 100 * 1024,
        uploadThroughput: 50 * 1024,
        connectionType: "cellular3g",
      });
      await page.navigate("/index.html?path=/chats/fixture&identityProbe=1");
      await page.wait(
        "document.querySelector('[role=dialog]')?.textContent.includes('saved GitHub token')",
      );
      const dismiss = async () => {
        await page.evaluate(
          "[...document.querySelectorAll('button')].find(b=>b.textContent==='Not now').click()",
        );
        await page.wait("!document.querySelector('[role=dialog]')");
      };
      const switchViewer = async (next) => {
        viewerId = next;
        await page.evaluate("window.fixtureRefreshIdentity()");
        await page.wait(
          "document.querySelector('#viewer')?.dataset.id===" +
            JSON.stringify(next),
        );
      };
      await dismiss();
      await switchViewer("other-viewer");
      await page.wait(
        "document.querySelector('[role=dialog]')?.textContent.includes('GitHub rejected')",
      );
      // A same-route account switch must not inherit the first viewer's
      // dismissal or cached token reason.
      await dismiss();
      holdViewer = "delayed-viewer";
      await switchViewer("delayed-viewer");
      for (let i = 0; i < 40 && !delayed.has("delayed-viewer"); i++)
        await wait(100);
      assert.ok(
        delayed.has("delayed-viewer"),
        "Delayed status request started",
      );
      assert.equal(
        await page.evaluate("Boolean(document.querySelector('[role=dialog]'))"),
        false,
      );
      await switchViewer("connected-viewer");
      for (
        let i = 0;
        i < 40 && !statusReceipts.includes("connected-viewer");
        i++
      )
        await wait(100);
      assert.ok(statusReceipts.includes("connected-viewer"));
      delayed.get("delayed-viewer")();
      await wait(1000);
      assert.equal(
        await page.evaluate("Boolean(document.querySelector('[role=dialog]'))"),
        false,
        "An old delayed reconnect must not appear for a connected account",
      );
      await switchViewer("wrong-receipt");
      for (let i = 0; i < 40 && !statusReceipts.includes("wrong-receipt"); i++)
        await wait(100);
      assert.ok(statusReceipts.includes("wrong-receipt"));
      await wait(1000);
      assert.equal(
        await page.evaluate("Boolean(document.querySelector('[role=dialog]'))"),
        false,
        "A receipt for the wrong authenticated account must not be used",
      );
      await switchViewer("fresh-viewer");
      await page.wait(
        "document.querySelector('[role=dialog]')?.textContent.includes('GitHub rejected')",
      );
      assert.deepEqual(page.errors, []);
      assert.deepEqual(page.blockedOrigins, []);
      console.log(
        JSON.stringify({
          identityProbe: true,
          statusReceipts,
          sameRouteDismissalReset: true,
          staleResponseDenied: true,
          wrongReceiptDenied: true,
          throttle: "300ms/100KiBps",
        }),
      );
    } finally {
      for (const release of delayed.values()) release();
      await page.close();
    }
  }
} finally {
  for (const release of delayed.values()) release();
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
}
