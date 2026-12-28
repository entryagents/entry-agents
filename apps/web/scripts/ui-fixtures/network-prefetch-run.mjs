import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createPage, launchChrome } from "./chromium.mjs";

const baseline = process.argv.includes("--baseline");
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
    if (req.method !== "GET" || !Object.hasOwn(mime, path))
      return res.writeHead(404).end();
    try {
      res
        .writeHead(200, {
          "Content-Type": mime[path],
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
  const profiles = baseline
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
  if (!baseline)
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
      await page.navigate(`/index.html?network=${network}`);
      await page.wait(`document.querySelector("#fixture-chat-shell")`);
      if (!mobile)
        await page.wait(`document.querySelector('button[title="Session 1"]')`);
      await new Promise((resolve) => setTimeout(resolve, 650));
      const startup = await page.evaluate("window.prefetches.slice()");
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
        const tab=find('Child 1');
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
        `(()=>{const tab=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Child 1');tab.focus();tab.click();return window.prefetches.includes('/chats/child-1')})()`,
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
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
}
