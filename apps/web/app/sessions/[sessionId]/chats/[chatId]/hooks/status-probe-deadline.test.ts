import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Exercise the actual hook in an isolated runtime. A fake read ignores abort
// intentionally, proving late completion cannot reconcile stale status.
for (const phase of ["headers", "body"] as const) {
  test(`a hung status ${phase} releases recovery polling and ignores its late result`, () => {
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
import { mock } from "bun:test";
const layouts = [], effects = [];
mock.module("react", () => ({
  useRef: (value) => ({ current: value }),
  useCallback: (value) => value,
  useLayoutEffect: (effect) => layouts.push(effect),
  useEffect: (effect) => effects.push(effect),
}));
let poll, probes = 0, retries = 0, now = 100000;
let releaseOld, firstSignal, timerId = 0;
const attempts = [], timers = new Map();
const realSetTimeout = globalThis.setTimeout;
const flush = () => new Promise(resolve => realSetTimeout(resolve, 0));
Date.now = () => now;
globalThis.setTimeout = (callback, delay) => {
  const id = ++timerId;
  timers.set(id, { callback, due: now + delay });
  return id;
};
globalThis.clearTimeout = (id) => timers.delete(id);
const fireTimers = () => {
  for (const [id, timer] of timers) {
    if (timer.due > now) continue;
    timers.delete(id);
    timer.callback();
  }
};
globalThis.window = {
  addEventListener() {}, removeEventListener() {},
  setInterval(callback) { poll = callback; return 1; }, clearInterval() {},
  sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
};
globalThis.document = {
  visibilityState: "visible", addEventListener() {}, removeEventListener() {},
};
const terminal = revision => ({ chats: [{
  id: "synthetic-viewer", status: "completed", isStreaming: false,
  assistantCheckpointRevision: revision, lastSettledStreamId: "wrun_fixture",
}] });
const old = new Promise(resolve => { releaseOld = resolve; });
globalThis.fetch = async (_url, init) => {
  probes++;
  if (probes === 1) {
    firstSignal = init.signal;
    return ${JSON.stringify(phase)} === "headers"
      ? await old
      : { ok: true, json: () => old };
  }
  return new Response(JSON.stringify(terminal(9)));
};
const { useStreamRecovery } = await import("./app/sessions/[sessionId]/chats/[chatId]/hooks/use-stream-recovery.ts");
useStreamRecovery({
  sessionId: "synthetic-session", chatId: "synthetic-viewer",
  status: "ready", isChatInFlight: false, hasAssistantRenderableContent: true,
  retryChatStream() { retries++; return true; },
  onReconcileSnapshot(expected) { attempts.push(expected.minimumRevision); return true; },
});
layouts.forEach(effect => effect());
effects.forEach(effect => effect());
now += 2500; poll(); await flush();
const before = probes;
for (let i = 0; i < 4; i++) {
  now += 2500; fireTimers(); await flush(); poll(); await flush();
}
const after = probes;
releaseOld(${JSON.stringify(phase)} === "headers"
  ? new Response(JSON.stringify(terminal(1)))
  : terminal(1));
await flush(); await flush();
console.log(JSON.stringify({ before, after, attempts, retries,
  firstAborted: firstSignal?.aborted === true, remainingTimers: timers.size }));
`,
      ],
      {
        cwd: new URL("../../../../../../", import.meta.url),
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      before: 1,
      after: 2,
      attempts: [9],
      retries: 0,
      firstAborted: true,
      remainingTimers: 0,
    });
  });
}
