import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createPage, launchChrome } from "./chromium.mjs";

const baseline = process.argv.includes("--baseline");
const waterfall = process.argv.includes("--waterfall");
const paletteProbe = process.argv.includes("--palette-probe");
const paletteBaseline = process.argv.includes("--palette-baseline");
const accountProbe = process.argv.includes("--account-probe");
const input = process.argv.find((item) => item.startsWith("--input="));
const tmp = await mkdtemp(join(tmpdir(), "entry-network-prefetch-"));
const work = input ? resolve(input.slice(8)) : tmp;
let browser, server;
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "network-prefetch-build.mjs"), work],
      { cwd: resolve(import.meta.dirname, "../.."), stdio: "inherit" },
    );
    assert.equal(build.status, 0);
  }
  const mime = {
    "index.html": "text/html",
    "global.css": "text/css",
    "network-prefetch-fixture.css": "text/css",
    "network-prefetch-fixture.js": "text/javascript",
  };
  server = createServer(async (req, res) => {
    const path =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    const contentType = Object.hasOwn(mime, path)
      ? mime[path]
      : /^chunk-[\w-]+\.js$/.test(path)
        ? "text/javascript"
        : null;
    if (req.method !== "GET" || !contentType) return res.writeHead(404).end();
    try {
      res
        .writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
        })
        .end(await readFile(join(work, path)));
    } catch {
      res.end();
    }
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome(join(tmp, "profile"));
  const profiles =
    paletteProbe || accountProbe || waterfall
      ? ["slow"]
      : baseline
        ? ["slow"]
        : [
            "slow",
            "twoG",
            "slowTwoG",
            "saveData",
            "offline",
            "highRtt",
            "narrow",
            "unknown",
            "fast",
          ];
  const scenarios = profiles.map((network) => ({ network, mobile: false }));
  if (paletteProbe || waterfall)
    scenarios.push({ network: "slow", mobile: true });
  else if (!baseline)
    scenarios.push(
      { network: "slow", mobile: true },
      { network: "fast", mobile: true },
    );
  for (const { network, mobile } of scenarios) {
    const page = await createPage(browser, origin, {
      width: mobile ? 375 : 1440,
      height: mobile ? 812 : 900,
      mobile,
    });
    try {
      if (paletteProbe) {
        await page.navigate("/index.html?paletteProbe=1&waterfall=1");
        await page.wait(
          "document.querySelector('#palette-probe')?.dataset.viewer==='fixture-user'",
        );
        const visible = () =>
          page.evaluate(
            `(()=>[...document.querySelectorAll('[cmdk-item]')].map(x=>x.textContent.trim()).filter(x=>x.startsWith('Session ')||x==='New account server title'||x.startsWith('/account-a-command')||x.startsWith('/account-b-command')))()`,
          );
        const closedCalls = await page.evaluate("window.calls.slice()");
        assert.ok(
          !closedCalls.some(
            (x) =>
              x.startsWith("/api/sessions") || x === "/api/plugins/commands",
          ),
        );
        const paletteChunkRequested = () =>
          page.evaluate(
            "performance.getEntriesByType('resource').some(e=>e.name.includes('/chunk-command-palette-dialog-'))",
          );
        if (!paletteBaseline)
          assert.equal(await paletteChunkRequested(), false);
        if (mobile) await page.evaluate("window.openPalette()");
        else
          assert.equal(
            await page.evaluate(
              "window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,cancelable:true}))",
            ),
            false,
            "First keyboard shortcut opens the cold palette",
          );
        await page.wait(
          "[...document.querySelectorAll('[cmdk-item]')].some(x=>x.textContent.trim()==='Session 0')",
        );
        if (!paletteBaseline) assert.equal(await paletteChunkRequested(), true);
        await page.wait("document.activeElement.matches('[cmdk-input]')");
        await page.wait(
          "[...document.querySelectorAll('[cmdk-item]')].some(x=>x.textContent.trim().startsWith('/account-a-command'))",
        );
        const before = await visible();
        await page.evaluate(
          "window.setPaletteListFailure(true);window.switchPaletteAccount('new-account')",
        );
        await page.wait(
          "document.querySelector('#palette-probe').dataset.viewer==='fixture-user-2'",
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        const switched = await visible();
        if (paletteBaseline) {
          assert.ok(switched.includes("Session 0"), JSON.stringify(switched));
          console.log(
            JSON.stringify({
              mobile,
              before,
              switched,
              verifiedViewer: "fixture-user-2",
              failure: true,
            }),
          );
          break;
        }
        assert.deepEqual(switched, []);
        const close = async () => {
          await page.key("Escape");
          await page.wait("!document.querySelector('[cmdk-root]')");
        };
        const open = async () => {
          await page.evaluate("window.openPalette()");
          await page.wait("document.querySelector('[cmdk-root]')");
        };
        await close();
        await page.evaluate(
          "window.setPaletteListFailure(false);window.setPaletteWrongReceipt(true)",
        );
        await open();
        await new Promise((resolve) => setTimeout(resolve, 650));
        assert.deepEqual(await visible(), []);
        await close();
        await page.evaluate("window.setPaletteWrongReceipt(false)");
        await open();
        await page.wait(
          "[...document.querySelectorAll('[cmdk-item]')].some(x=>x.textContent.trim()==='New account server title')",
        );
        await page.wait(
          "[...document.querySelectorAll('[cmdk-item]')].some(x=>x.textContent.trim().startsWith('/account-b-command'))",
        );
        const recovered = await visible();
        assert.ok(
          recovered.every(
            (x) =>
              !x.startsWith("Session ") && !x.startsWith("/account-a-command"),
          ),
        );
        await page.evaluate(
          "[...document.querySelectorAll('[cmdk-item]')].find(x=>x.textContent.trim()==='New account server title').click()",
        );
        await page.wait("window.pushes.includes('/chats/new-account-chat')");
        await page.wait("!document.querySelector('[cmdk-root]')");
        await page.evaluate("window.switchPaletteAccount('active')");
        await page.wait(
          "document.querySelector('#palette-probe').dataset.viewer==='fixture-user'",
        );
        await page.evaluate("window.holdPaletteNextResponse()");
        await open();
        await page.wait("window.fixtureHeldCount===1");
        await page.evaluate("window.switchPaletteAccount('new-account')");
        await page.wait(
          "document.querySelector('#palette-probe').dataset.viewer==='fixture-user-2'",
        );
        await page.wait(
          "[...document.querySelectorAll('[cmdk-item]')].some(x=>x.textContent.trim()==='New account server title')",
        );
        await page.evaluate("window.releaseFixtureResponse()");
        await new Promise((resolve) => setTimeout(resolve, 650));
        assert.deepEqual(await visible(), recovered);
        await page.evaluate("window.switchPaletteAccount('signed-out')");
        await page.wait(
          "document.querySelector('#palette-probe').dataset.viewer==='signed-out'",
        );
        assert.deepEqual(await visible(), []);
        await close();
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        assert.equal(page.blockedOrigins.length, 0);
        console.log(
          JSON.stringify({
            mobile,
            before,
            switched,
            recovered,
            wrongReceiptDenied: true,
            navigation: true,
            oldResponseDenied: true,
            signedOutHidden: true,
            closedCalls,
          }),
        );
        continue;
      }
      if (accountProbe) {
        await page.navigate("/index.html?accountProbe=1&waterfall=1");
        await page.wait(
          "document.querySelector('#account-probe')?.dataset.visibleIds.includes('session-0')",
        );
        const read = () =>
          page.evaluate(
            "({...document.querySelector('#account-probe').dataset, calls:window.waterfall.slice()})",
          );
        const before = await read();
        await page.evaluate(
          "window.captureOldMutation(); window.beginHeldRefresh()",
        );
        await page.wait("window.fixtureHeldCount===1");
        await page.evaluate("window.switchMinimalAccount()");
        await page.wait(
          "document.querySelector('#account-probe').dataset.viewer==='fixture-user-2'",
        );
        await page.wait(
          "document.querySelector('#account-probe').dataset.visibleIds==='new-account-session'",
        );
        const switched = await read();
        assert.equal(switched.verifiedIds, "new-account-session");
        assert.ok(!switched.visibleIds.includes("session-0"));
        await page.evaluate(
          "window.releaseFixtureResponse(); window.oldFixtureMutation()",
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        const settled = await read();
        assert.equal(settled.visibleIds, "new-account-session");
        assert.ok(!settled.visibleTitles.includes("OLD MUTATION"));
        await page.evaluate(
          "window.setWrongReceipt(true); window.refreshMinimalAccount().catch(()=>{})",
        );
        await page.wait(
          "document.querySelector('#account-probe').dataset.visibleIds===''",
        );
        await page.evaluate(
          "window.setWrongReceipt(false); window.refreshMinimalAccount()",
        );
        await page.wait(
          "document.querySelector('#account-probe').dataset.visibleIds==='new-account-session'",
        );
        await page.evaluate("window.beginHeldRefresh()");
        await page.wait("window.fixtureHeldCount===2");
        await page.evaluate("window.signoutMinimalAccount()");
        await page.wait(
          "document.querySelector('#account-probe').dataset.visibleIds===''",
        );
        await page.evaluate("window.releaseFixtureResponse()");
        await new Promise((resolve) => setTimeout(resolve, 600));
        const signedOut = await read();
        assert.equal(signedOut.visibleIds, "");
        assert.deepEqual(page.errors, []);
        assert.deepEqual(page.blockedOrigins, []);
        console.log(
          JSON.stringify({
            before,
            switched,
            settled,
            wrongReceiptHidden: true,
            signedOut,
          }),
        );
        break;
      }
      await page.navigate(
        `/index.html?network=${network}${waterfall ? "&waterfall=1" : ""}`,
      );
      await page.wait(`document.querySelector("#fixture-chat-shell")`);
      if (!mobile)
        await page.wait(`document.querySelector('button[title="Session 1"]')`);
      await new Promise((resolve) => setTimeout(resolve, 650));
      const startup = await page.evaluate("window.prefetches.slice()");
      if (waterfall) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        console.log(
          JSON.stringify({
            mobile,
            startupCalls: await page.evaluate("window.waterfall.slice()"),
            shellReady: await page.evaluate(
              "Boolean(document.querySelector('#fixture-chat-shell'))",
            ),
          }),
        );
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        assert.equal(page.blockedOrigins.length, 0);
        await page.wait("typeof window.updateFixtureTitle==='function'");
        await page.evaluate("window.updateFixtureTitle()");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Changed fixture title'",
        );
        await page.evaluate("window.revalidateFixtureSessions()");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Session 0'",
        );
        await page.evaluate("window.renameFixtureTitle()");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Renamed by fixture'",
        );
        await page.evaluate("window.revalidateFixtureSessions()");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Renamed by fixture'",
        );
        await page.evaluate("window.navigateFixtureView('sibling')");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Session 1'",
        );
        await page.evaluate("window.navigateFixtureView('archived')");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Archived title from server'",
        );
        if (mobile) {
          const sidebarOpen = await page.evaluate(
            `Boolean(document.querySelector('button[title^="View archived chats"]'))`,
          );
          if (!sidebarOpen)
            await page.evaluate(
              `document.querySelector('button[aria-label="Show sidebar"]').click()`,
            );
        }
        await page.wait(
          `document.querySelector('button[title^="View archived chats"]')`,
        );
        await page.evaluate(
          `document.querySelector('button[title^="View archived chats"]').click()`,
        );
        await page.wait(
          `document.querySelector('button[title="fixture-user archived title 0"]')`,
        );
        await page.evaluate(
          "window.holdFixtureArchive();[...document.querySelectorAll('button')].find(b=>b.textContent==='Load more archived sessions').click()",
        );
        await page.wait("window.fixtureHeldCount===1");
        await page.evaluate("window.navigateFixtureView('non-owner')");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Authorized non-owner title'",
        );
        await page.wait(
          `!document.querySelector('button[title="fixture-user archived title 0"]')`,
        );
        await page.evaluate("window.releaseFixtureResponse()");
        await page.wait(
          "window.waterfall.some(c=>c.url.includes('status=archived')&&c.url.includes('offset=1')&&c.finishedMs)",
        );
        await page.wait(
          `!document.querySelector('button[title="fixture-user archived title 1"]')`,
        );
        await page.evaluate("window.navigateFixtureView('new-account')");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='New account server title'",
        );
        await page.wait(
          "window.readFixtureTitleState().sessionId==='new-account-session' && window.readFixtureTitleState().viewerId==='fixture-user-2'",
        );
        await page.evaluate("window.revalidateFixtureSessions()");
        const firstAccountRefresh = await page.evaluate(
          "window.readFixtureTitleState().cache?.sessions.some(row=>row.id==='new-account-session')",
        );
        // The existing unscoped list can lose an account-change revalidation
        // race to a concurrent child-summary mutation. Title must stay on
        // the authorized server fallback until the parent really refreshes.
        if (!firstAccountRefresh) {
          assert.equal(
            await page.evaluate(
              "document.querySelector('#fixture-title').textContent",
            ),
            "New account server title",
          );
          await new Promise((resolve) => setTimeout(resolve, 1200));
          await page.evaluate("window.revalidateFixtureSessions()");
        }
        await page.wait(
          "window.readFixtureTitleState().cache?.sessions.some(row=>row.id==='new-account-session')",
        );
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='New account server title'",
        );
        await page.evaluate("window.updateFixtureTitle()");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Changed fixture title'",
        );
        if (mobile) {
          const archiveVisible = await page.evaluate(
            `Boolean(document.querySelector('button[title^="View archived chats"]'))`,
          );
          if (!archiveVisible)
            await page.evaluate(
              `document.querySelector('button[aria-label="Show sidebar"]').click()`,
            );
        }
        await page.wait(
          `document.querySelector('button[title^="View archived chats"]')`,
        );
        await page.evaluate(
          `window.setArchiveWrongReceipt(true);document.querySelector('button[title^="View archived chats"]').click()`,
        );
        await page.wait(
          "[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Retry')",
        );
        assert.equal(
          await page.evaluate(
            `Boolean(document.querySelector('button[title^="fixture-user archived"]'))`,
          ),
          false,
        );
        await page.evaluate(
          "window.setArchiveWrongReceipt(false);[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Retry').click()",
        );
        await page.wait(
          `document.querySelector('button[title="fixture-user-2 archived title 0"]')`,
        );
        await page.evaluate(
          "[...document.querySelectorAll('button')].find(b=>b.textContent==='Load more archived sessions').click()",
        );
        await page.wait(
          `document.querySelector('button[title="fixture-user-2 archived title 1"]')`,
        );
        await page.evaluate(
          `document.querySelector('button[aria-label="Actions for fixture-user-2 archived title 0"]').focus()`,
        );
        await page.key("Enter");
        await page.wait(
          `[...document.querySelectorAll('[role=menuitem]')].some(b=>b.textContent.includes('Unarchive chat'))`,
        );
        await page.evaluate(
          `[...document.querySelectorAll('[role=menuitem]')].find(b=>b.textContent.includes('Unarchive chat')).click()`,
        );
        await page.wait(
          `!document.querySelector('button[title="fixture-user-2 archived title 0"]')`,
        );
        await page.evaluate(
          "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='← Chats').click()",
        );
        await page.wait(
          `document.querySelector('button[title="fixture-user-2 archived title 0"]')`,
        );
        await page.evaluate("window.navigateFixtureView('active')");
        await page.wait(
          "document.querySelector('#fixture-title').textContent==='Renamed by fixture'",
        );
        const after = await page.evaluate("window.waterfall.slice()");
        assert.ok(
          after.some((c) => c.url === "/api/sessions?status=active"),
          JSON.stringify(after),
        );
        assert.ok(
          !after.some((c) => c.url === "/api/sessions"),
          JSON.stringify(after),
        );
        console.log(
          JSON.stringify({
            mobile,
            titleCacheUpdate: true,
            activeOwnerRevalidation: true,
            rename: true,
            accountNavigation: true,
            archiveFallback: true,
            archivePaging: true,
            oldArchiveResponseHidden: true,
            wrongArchiveReceiptDenied: true,
            unarchive: true,
            firstAccountRefresh,
            after,
          }),
        );
        continue;
      }

      if (baseline) {
        assert.equal(startup.length, 24, JSON.stringify(startup));
        console.log(
          JSON.stringify({
            network,
            startupPrefetchCalls: startup.length,
            calls: startup,
          }),
        );
        continue;
      }
      assert.deepEqual(startup, [], JSON.stringify(startup));
      if (mobile) {
        await page.evaluate(
          `document.querySelector('button[aria-label="Show sidebar"]').click()`,
        );
        await page.wait(`document.querySelector('button[title="Session 1"]')`);
      }
      const effects = await page.evaluate(`(()=>{
        const find=(title)=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===title);
        const tab=[...document.querySelectorAll('#fixture-chat-tabs button')].find(b=>b.textContent.trim()==='Child 1');
        const session=document.querySelector('button[title="Session 1"]');
        const child=document.querySelector('.sable-child-row');
        const reviews=find('Reviews');
        session.focus(); tab.focus(); child?.focus(); reviews?.focus();
        return window.prefetches.slice();
      })()`);
      if (network === "fast") {
        assert.ok(effects.includes("/chats/other-chat-1"));
        if (!mobile) assert.ok(effects.includes("/chats/child-1"));
      } else {
        assert.deepEqual(effects, []);
        assert.ok(
          await page.evaluate(
            `(()=>{window.setFixtureNetwork('fast');document.querySelector('button[title="Session 2"]').focus();const prefetched=window.prefetches.includes('/chats/other-chat-2');window.setFixtureNetwork('${network}');return prefetched})()`,
          ),
        );
      }
      await page.evaluate(
        `document.querySelector('button[title="Session 1"]').click()`,
      );
      await page.wait("window.pushes.includes('/chats/other-chat-1')");
      if (mobile)
        await page.wait(`!document.querySelector('button[title="Session 1"]')`);
      const tabEffects = await page.evaluate(
        `(()=>{const tab=[...document.querySelectorAll('#fixture-chat-tabs button')].find(b=>b.textContent.trim()==='Child 1');tab.focus();tab.click();return window.prefetches.includes('/chats/child-1')})()`,
      );
      assert.equal(tabEffects, network === "fast");
      await page.wait("window.pushes.includes('/chats/child-1')");
      assert.equal(page.errors.length, 0, page.errors.join(" "));
      assert.equal(page.blockedOrigins.length, 0);
      console.log(
        JSON.stringify({
          network,
          mobile,
          startupPrefetchCalls: startup.length,
          intentPrefetchCalls: effects.length,
          navigation: await page.evaluate("window.pushes.slice()"),
        }),
      );
    } catch (error) {
      const debug = await page
        .evaluate(
          "({title:document.querySelector('#fixture-title')?.textContent,state:window.readFixtureTitleState?.(),waterfall:window.waterfall})",
        )
        .catch(() => null);
      console.error(JSON.stringify(debug));
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
}
