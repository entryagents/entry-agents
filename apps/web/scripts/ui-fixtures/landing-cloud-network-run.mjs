import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createPage, launchChrome } from "./chromium.mjs";
const root = resolve(import.meta.dirname, "../..");
const baseline = process.argv.includes("--baseline");
const canvasProbe = process.argv.includes("--canvas");
const temp = await mkdtemp(join(tmpdir(), "entry-landing-cloud-"));
const require = createRequire(import.meta.url);
const nextRequire = createRequire(require.resolve("next/package.json"));
const sharp = nextRequire("sharp");
const build = spawnSync(
  process.env.BUN || "bun",
  [join(import.meta.dirname, "landing-cloud-network-build.mjs"), temp],
  { cwd: root, stdio: "inherit" },
);
assert.equal(build.status, 0);
let browser, server;
const images = new Map();
const records = [];
try {
  server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const files = {
      "/": "index.html",
      "/index.html": "index.html",
      "/global.css": "global.css",
      "/landing-cloud-network-fixture.js": "landing-cloud-network-fixture.js",
      "/landing-cloud-network-fixture.css": "landing-cloud-network-fixture.css",
    };
    try {
      if (url.pathname === "/_next/image") {
        const asset = url.searchParams.get("url");
        const width = Number(url.searchParams.get("w"));
        if (
          ![
            "/images/hero-cloud-dark.jpg",
            "/images/hero-cloud-light.jpg",
          ].includes(asset) ||
          !Number.isInteger(width) ||
          width < 16 ||
          width > 3840 ||
          url.searchParams.get("q") !== "75"
        )
          return res.writeHead(404).end();
        const key = asset + ":" + width;
        if (!images.has(key))
          images.set(
            key,
            await sharp(join(root, "public", asset))
              .resize({ width, withoutEnlargement: true })
              .webp({ quality: 75 })
              .toBuffer(),
          );
        const data = images.get(key);
        records.push({ asset, width, bytes: data.byteLength });
        return res
          .writeHead(200, {
            "Content-Type": "image/webp",
            "Cache-Control": "public, max-age=3600",
          })
          .end(data);
      }
      if (Object.hasOwn(files, url.pathname)) {
        const file = files[url.pathname];
        const type = file.endsWith(".js")
          ? "text/javascript"
          : file.endsWith(".css")
            ? "text/css"
            : "text/html";
        return res
          .writeHead(200, {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "Content-Security-Policy":
              "connect-src 'self';frame-src 'none';object-src 'none'",
          })
          .end(await readFile(join(temp, file)));
      }
    } catch (error) {
      console.error(error);
    }
    return res.writeHead(404).end();
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome(join(temp, "profile"));
  if (canvasProbe) {
    for (const mobile of [true, false]) {
      const page = await createPage(browser, origin, {
        width: mobile ? 375 : 1440,
        height: mobile ? 812 : 900,
        mobile,
      });
      try {
        await page.navigate("/index.html?theme=dark&canvas=1");
        await page.wait(
          "document.querySelectorAll('canvas').length===2 && (window.cloudDraws.hero||0)>0",
        );
        const read = () => page.evaluate("({...window.cloudDraws})");
        const sample = async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const start = await read();
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const end = await read();
          return {
            hero: (end.hero || 0) - (start.hero || 0),
            closing: (end.closing || 0) - (start.closing || 0),
          };
        };
        if (!baseline)
          await page.wait(
            "window.cloudVisibility.hero===true && window.cloudVisibility.closing===false",
          );
        const first = await sample();
        assert.ok(first.hero > 0);
        if (baseline) assert.ok(first.closing > 0);
        else assert.equal(first.closing, 0);
        await page.evaluate(
          "document.querySelector('#closing').scrollIntoView({behavior:'instant'})",
        );
        if (!baseline)
          await page.wait(
            "window.cloudVisibility.hero===false && window.cloudVisibility.closing===true",
          );
        const second = await sample();
        assert.ok(second.closing > 0);
        if (baseline) assert.ok(second.hero > 0);
        else assert.equal(second.hero, 0);
        await page.evaluate(
          "document.querySelector('#hero').scrollIntoView({behavior:'instant'})",
        );
        if (!baseline)
          await page.wait(
            "window.cloudVisibility.hero===true && window.cloudVisibility.closing===false",
          );
        const back = await sample();
        assert.ok(back.hero > 0);
        if (baseline) assert.ok(back.closing > 0);
        else assert.equal(back.closing, 0);
        if (!baseline) {
          await page.evaluate("window.setFixtureHidden(true)");
          const hidden = await sample();
          assert.deepEqual(hidden, { hero: 0, closing: 0 });
          await page.evaluate("window.setFixtureHidden(false)");
          const resumed = await sample();
          assert.ok(resumed.hero > 0);
          assert.equal(resumed.closing, 0);
          await page.evaluate(
            "document.documentElement.classList.toggle('dark')",
          );
          const themed = await sample();
          assert.ok(themed.hero > 0);
          assert.equal(themed.closing, 0);
          const previousWidth = await page.evaluate(
            "document.querySelector('#hero canvas').width",
          );
          await page.evaluate(
            "document.querySelector('#hero').style.width='50%'",
          );
          await page.wait(
            `document.querySelector('#hero canvas').width<${previousWidth}`,
          );
          const resized = await sample();
          assert.ok(resized.hero > 0);
          assert.equal(resized.closing, 0);
          assert.equal(await page.evaluate("window.canvasObserverCount()"), 2);
          await page.evaluate("window.unmountCanvasFixture()");
          await page.wait("document.querySelectorAll('canvas').length===0");
          assert.equal(await page.evaluate("window.canvasObserverCount()"), 0);
          const unmounted = await sample();
          assert.deepEqual(unmounted, { hero: 0, closing: 0 });
          console.log(
            JSON.stringify({
              mobile,
              hidden,
              resumed,
              themed,
              resized,
              documentVisibilityMocked: true,
              unmounted,
              observersReleased: true,
            }),
          );
        }
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        assert.equal(page.blockedOrigins.length, 0);
        console.log(
          JSON.stringify({
            mobile,
            first,
            second,
            back,
            oneSecondDrawCalls: true,
          }),
        );
      } finally {
        await page.close();
      }
    }
    if (!baseline) {
      const page = await createPage(browser, origin, {
        width: 375,
        height: 812,
        mobile: true,
      });
      try {
        await page.send("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: "reduce" }],
        });
        await page.navigate("/index.html?theme=dark&canvas=1");
        await page.wait("(window.cloudDraws.hero||0)>0");
        const read = () => page.evaluate("({...window.cloudDraws})");
        await new Promise((resolve) => setTimeout(resolve, 350));
        const stable = await read();
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.deepEqual(await read(), stable);
        assert.equal(stable.closing || 0, 0);
        await page.evaluate(
          "document.documentElement.classList.toggle('dark')",
        );
        await page.wait(`window.cloudDraws.hero>${stable.hero}`);
        const themed = await read();
        await page.evaluate(
          "document.querySelector('#hero').style.width='50%'",
        );
        await page.wait(`window.cloudDraws.hero>${themed.hero}`);
        await page.evaluate(
          "document.querySelector('#closing').scrollIntoView({behavior:'instant'})",
        );
        await page.wait("(window.cloudDraws.closing||0)>0");
        await new Promise((resolve) => setTimeout(resolve, 350));
        const closing = await read();
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.deepEqual(await read(), closing);
        console.log(
          JSON.stringify({
            reducedMotion: true,
            staticFrame: true,
            themeRedrawn: true,
            resizedRedrawn: true,
            closingStaticFrame: true,
            stable,
            closing,
          }),
        );
        assert.equal(page.errors.length, 0, page.errors.join(" "));
        assert.equal(page.blockedOrigins.length, 0);
      } finally {
        await page.close();
      }
    }
  } else
    for (const variant of ["hero", "login"]) {
      for (const theme of ["light", "dark"]) {
        for (const mobile of [true, false]) {
          const page = await createPage(browser, origin, {
            width: mobile ? 375 : 1440,
            height: mobile ? 812 : 900,
            mobile,
          });
          try {
            await page.send("Network.clearBrowserCache");
            await page.send("Network.emulateNetworkConditions", {
              offline: false,
              latency: 300,
              downloadThroughput: 75000,
              uploadThroughput: 37500,
              connectionType: "cellular3g",
            });
            const start = records.length;
            await page.navigate(
              `/index.html?theme=${theme}&variant=${variant}`,
            );
            const selected =
              theme === "dark" ? "hero-cloud-dark.jpg" : "hero-cloud-light.jpg";
            await page.wait(
              `[...document.images].some(i=>i.currentSrc.includes('${selected}')&&i.complete&&i.naturalWidth>0&&getComputedStyle(i).display!=='none')`,
            );
            await new Promise((resolve) => setTimeout(resolve, 550));
            const initial = records.slice(start);
            const visible = await page.evaluate(
              `([...document.images].filter(i=>getComputedStyle(i).display!=='none').map(i=>({src:i.currentSrc,complete:i.complete,loading:i.loading,fetchPriority:i.fetchPriority})))`,
            );
            const resource = await page.evaluate(
              `performance.getEntriesByType('resource').filter(e=>e.name.includes('/_next/image')).map(e=>({url:e.name,decoded:e.decodedBodySize,transfer:e.transferSize,start:Math.round(e.startTime),end:Math.round(e.responseEnd)}))`,
            );
            assert.ok(initial.some((i) => i.asset.endsWith(selected)));
            if (baseline)
              assert.ok(
                initial.some((i) => !i.asset.endsWith(selected)),
                JSON.stringify(initial),
              );
            else
              assert.ok(
                initial.every((i) => i.asset.endsWith(selected)),
                JSON.stringify(initial),
              );
            assert.ok(
              visible.length > 0 &&
                visible.every((i) => i.src.includes(selected)),
            );
            await page.evaluate(
              "document.documentElement.classList.toggle('dark')",
            );
            const other =
              theme === "dark" ? "hero-cloud-light.jpg" : "hero-cloud-dark.jpg";
            await page.wait(
              `[...document.images].some(i=>i.currentSrc.includes('${other}')&&i.complete&&i.naturalWidth>0&&getComputedStyle(i).display!=='none')`,
            );
            assert.equal(page.errors.length, 0, page.errors.join(" "));
            assert.equal(page.blockedOrigins.length, 0);
            console.log(
              JSON.stringify({
                variant,
                theme,
                mobile,
                initial,
                bytes: initial.reduce((n, i) => n + i.bytes, 0),
                visible,
                resource,
                themeSwitch: true,
              }),
            );
          } finally {
            await page.close();
          }
        }
      }
    }
} finally {
  await browser?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  await rm(temp, { recursive: true, force: true });
}
