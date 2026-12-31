import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { createPage, launchChrome } from "./chromium.mjs";

const tmp = await mkdtemp(join(tmpdir(), "entry-user-image-browser-"));
const dist = process.argv[2] ?? tmp;
const mime = {
  "index.html": "text/html",
  "fixture.js": "text/javascript",
  "fixture.css": "text/css",
  "global.css": "text/css",
};
let browser, server;
try {
  if (!process.argv[2]) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "build.mjs"), dist],
      { cwd: resolve(import.meta.dirname, "../.."), stdio: "inherit" },
    );
    assert.equal(build.status, 0);
  }
  server = createServer(async (req, res) => {
    const path =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!Object.hasOwn(mime, path) || req.method !== "GET")
      return res.writeHead(404).end();
    res
      .writeHead(200, {
        "Content-Type": mime[path],
        "Content-Security-Policy":
          "connect-src 'self';frame-src 'none';object-src 'none'",
      })
      .end(await readFile(join(dist, path)));
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  browser = await launchChrome(join(tmp, "profile"));
  const origin = "http://127.0.0.1:" + server.address().port;
  for (const [width, height] of [
    [320, 720],
    [375, 800],
    [1440, 900],
  ]) {
    const page = await createPage(browser, origin, {
      width,
      height,
      mobile: width < 768,
    });
    try {
      await page.navigate(
        "/?surface=chat-notices&state=user-image-attachments",
      );
      await page.wait(
        `document.querySelector('img[alt="wide-synthetic.png"]')?.naturalWidth===320 && document.querySelector('img[alt="tall-synthetic.png"]')?.naturalHeight===320 && document.querySelector('img[alt="assistant-synthetic.png"]')?.naturalWidth===320 && document.body.innerText.includes("Continue the repository work.")`,
        15000,
      );
      const before = await page.evaluate(
        `(()=>{const get=(name)=>{const i=document.querySelector('img[alt="'+name+'"]'),r=i.getBoundingClientRect();return {natural:[i.naturalWidth,i.naturalHeight],width:i.clientWidth,height:i.clientHeight,fit:getComputedStyle(i).objectFit,top:r.top,bottom:r.bottom,left:r.left,right:r.right}}; const wide=get("wide-synthetic.png"),tall=get("tall-synthetic.png"),assistant=get("assistant-synthetic.png"),file=document.querySelector('a[title="synthetic.txt"]');return {wide,tall,assistant,text:document.body.innerText.includes("Continue the repository work."),file:file?.textContent,fileTop:file?.getBoundingClientRect().top,overflow:document.documentElement.scrollWidth>innerWidth}})()`,
      );
      assert.deepEqual(before.wide.natural, [320, 80]);
      assert.deepEqual(before.tall.natural, [80, 320]);
      assert.equal(before.wide.width, 220);
      assert.equal(before.wide.height, 55);
      assert.equal(before.tall.width, 36);
      assert.equal(before.tall.height, 144);
      assert.equal(before.wide.fit, "contain");
      assert.equal(before.tall.fit, "contain");
      assert.ok(before.wide.bottom <= before.tall.top);
      assert.ok(before.tall.bottom <= before.fileTop);
      assert.equal(before.assistant.width, 52);
      assert.equal(before.assistant.height, 52);
      assert.equal(before.text, true);
      assert.equal(before.file, "synthetic.txt");
      assert.equal(before.overflow, false);
      for (const [name, naturalWidth] of [
        ["wide-synthetic.png", 320],
        ["tall-synthetic.png", 80],
      ]) {
        const point = await page.evaluate(
          `(()=>{const b=document.querySelector('button[aria-label="Open ${name} full size"]');b.focus();const r=b.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,focused:document.activeElement===b,hit:b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))}})()`,
        );
        assert.ok(point.focused && point.hit);
        if (width >= 768) {
          await page.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Enter",
            code: "Enter",
            text: "\r",
            unmodifiedText: "\r",
            windowsVirtualKeyCode: 13,
          });
          await page.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Enter",
            code: "Enter",
            windowsVirtualKeyCode: 13,
          });
        } else {
          for (const type of ["mousePressed", "mouseReleased"])
            await page.send("Input.dispatchMouseEvent", {
              type,
              button: "left",
              clickCount: 1,
              x: point.x,
              y: point.y,
            });
        }
        await page.wait(
          `document.querySelector('[role=dialog] img[alt="${name}"]')?.naturalWidth===${naturalWidth}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 220));
        const opened = await page.evaluate(
          `(()=>{const d=document.querySelector('[role=dialog]'),i=d.querySelector("img");return {width:d.clientWidth,imageHeight:i.clientHeight,left:d.getBoundingClientRect().left,right:d.getBoundingClientRect().right,fit:getComputedStyle(i).objectFit,close:document.querySelector('[data-slot=dialog-close]')!==null}})()`,
        );
        assert.equal(opened.width, width < 768 ? width - 32 : 768);
        assert.ok(
          opened.left >= 0 &&
            opened.right <= width &&
            opened.imageHeight <= height * 0.85 + 1,
        );
        assert.equal(opened.fit, "contain");
        assert.equal(opened.close, true);
        await page.send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
        await page.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
        await page.wait('!document.querySelector("[role=dialog]")');
        await page.wait(
          `document.activeElement?.getAttribute("aria-label")==="Open ${name} full size"`,
        );
      }
      assert.deepEqual(page.errors, []);
      assert.deepEqual([...page.blockedOrigins], []);
      console.log(
        "PASS",
        width,
        "wide/tall upload previews, preserved text/file and assistant chip, accessible responsive viewers",
      );
    } finally {
      await page.close();
    }
  }
} finally {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
}
