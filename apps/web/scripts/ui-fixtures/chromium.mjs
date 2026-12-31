import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";

export async function findChrome() {
  const explicit = process.env.UI_FIXTURE_CHROME;
  if (explicit) {
    await access(explicit, constants.X_OK);
    return explicit;
  }
  const names =
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe", "chromium.exe"]
      : [
          "chromium",
          "chromium-browser",
          "google-chrome",
          "google-chrome-stable",
          "chrome",
        ];
  const directories = (process.env.PATH ?? "").split(delimiter);
  const candidates = directories.flatMap((dir) =>
    names.map((name) => join(dir, name)),
  );
  if (process.platform === "darwin")
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  if (process.platform === "win32")
    candidates.push(
      ...[
        process.env.PROGRAMFILES,
        process.env["PROGRAMFILES(X86)"],
        process.env.LOCALAPPDATA,
      ]
        .filter(Boolean)
        .flatMap((dir) => [
          join(dir, "Google/Chrome/Application/chrome.exe"),
          join(dir, "Microsoft/Edge/Application/msedge.exe"),
        ]),
    );
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Candidate is not installed; try the next path.
    }
  }
  throw new Error(
    "Install local Chromium/Chrome or set UI_FIXTURE_CHROME to its executable. The harness never downloads a browser.",
  );
}

export async function launchChrome(profile) {
  const executable = await findChrome();
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-extensions",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
  ];
  // Opt-in only for an isolated development container. Default keeps the
  // browser's sandbox; never pass secrets or arbitrary pages to this fixture.
  if (process.env.UI_FIXTURE_CHROME_NO_SANDBOX === "1") {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }
  const child = spawn(executable, args, {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
  });
  const events = new EventTarget();
  const pending = new Map();
  let lastId = 0;
  let buffer = Buffer.alloc(0);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-6000);
  });
  function fail(error) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  }
  child.on("error", fail);
  child.stdio[3].on("error", fail);
  child.on("exit", (code) =>
    fail(new Error(`Chromium exited (${code}): ${stderr}`)),
  );
  child.stdio[4].on("data", (data) => {
    buffer = Buffer.concat([buffer, data]);
    let end;
    while ((end = buffer.indexOf(0)) >= 0) {
      const chunk = buffer.subarray(0, end);
      buffer = buffer.subarray(end + 1);
      if (!chunk.length) continue;
      const message = JSON.parse(chunk.toString("utf8"));
      if (message.id) {
        const entry = pending.get(message.id);
        if (!entry) continue;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result);
      } else
        events.dispatchEvent(
          new CustomEvent(message.method, {
            detail: { params: message.params, sessionId: message.sessionId },
          }),
        );
    }
  });
  function send(method, params, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++lastId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chromium timed out: ${method}\n${stderr}`));
      }, 20_000);
      pending.set(id, { resolve, reject, timer });
      child.stdio[3].write(
        JSON.stringify({
          id,
          method,
          params: params ?? {},
          ...(sessionId ? { sessionId } : {}),
        }) + "\0",
        (error) => {
          if (error) {
            clearTimeout(timer);
            pending.delete(id);
            reject(error);
          }
        },
      );
    });
  }
  try {
    await send("Browser.getVersion");
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    send,
    events,
    async close() {
      try {
        await send("Browser.close");
      } catch {
        // Chromium may exit before it acknowledges Browser.close.
      }
      if (child.exitCode === null) child.kill();
    },
  };
}

export async function createPage(
  browser,
  origin,
  viewport,
  syntheticImages = {},
) {
  const { targetId } = await browser.send("Target.createTarget", {
    url: "about:blank",
  });
  const { sessionId } = await browser.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const send = (method, params) => browser.send(method, params, sessionId);
  const errors = [];
  const blockedOrigins = [];
  const syntheticImageRequests = [];
  const onError = ({ detail: { params: event, sessionId: session } }) => {
    if (session === sessionId)
      errors.push(
        event.exceptionDetails?.exception?.description ??
          event.exceptionDetails?.text,
      );
  };
  const onRequest = ({ detail: { params: event, sessionId: session } }) => {
    if (session !== sessionId) return;
    const url = new URL(event.request.url);
    // Exact synthetic fixture responses only; all other external requests
    // remain blocked. Never fetch a real publisher or provider URL.
    if (
      event.resourceType === "Image" &&
      Object.hasOwn(syntheticImages, url.href)
    ) {
      const body = syntheticImages[url.href];
      syntheticImageRequests.push({
        url: url.href,
        headers: event.request.headers,
      });
      void send("Fetch.fulfillRequest", {
        requestId: event.requestId,
        responseCode: body ? 200 : 404,
        responseHeaders: [
          { name: "Content-Type", value: "image/png" },
          { name: "Access-Control-Allow-Origin", value: "*" },
        ],
        body: body ?? "",
      }).catch(() => {});
      return;
    }
    const allowed =
      url.origin === origin || ["blob:", "data:"].includes(url.protocol);
    if (!allowed) blockedOrigins.push(url.origin);
    void send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", {
      requestId: event.requestId,
      ...(allowed ? {} : { errorReason: "Aborted" }),
    }).catch(() => {});
  };
  browser.events.addEventListener("Runtime.exceptionThrown", onError);
  browser.events.addEventListener("Fetch.requestPaused", onRequest);
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    mobile: viewport.mobile,
    deviceScaleFactor: 1,
  });
  await send("Emulation.setTouchEmulationEnabled", {
    enabled: viewport.mobile,
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text,
      );
    return result.result.value;
  };
  const wait = async (expression, timeout = 8000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (errors.length) throw new Error(errors.join("\n"));
      if (await evaluate(`Boolean(${expression})`)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `Fixture condition timed out: ${expression}\n${errors.join("\n")}`,
    );
  };
  const keys = { Enter: 13, Escape: 27, Tab: 9, Home: 36, ArrowDown: 40 };
  return {
    send,
    evaluate,
    wait,
    errors,
    blockedOrigins,
    syntheticImageRequests,
    async navigate(path) {
      await send("Page.navigate", { url: origin + path });
      await wait("document.readyState === 'complete'");
    },
    async key(key) {
      const keyCode = keys[key];
      await send("Input.dispatchKeyEvent", {
        type: key === "Enter" ? "keyDown" : "rawKeyDown",
        ...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
        key,
        code: key,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code: key,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
    },
    async screenshot() {
      const { data } = await send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      return Buffer.from(data, "base64");
    },
    async close() {
      browser.events.removeEventListener("Runtime.exceptionThrown", onError);
      browser.events.removeEventListener("Fetch.requestPaused", onRequest);
      await browser.send("Target.closeTarget", { targetId });
    },
  };
}
