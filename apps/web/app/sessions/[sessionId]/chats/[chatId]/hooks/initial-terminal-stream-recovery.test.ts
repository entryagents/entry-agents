import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Run the actual hook with synthetic React lifecycle/timers in an isolated
// Bun process so no React or fetch mocks leak into other test files.
test("first terminal poll reconciles a stale ready view, retries failed detail only on cadence", () => {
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
const attempts = [];
Date.now = () => now;
globalThis.window = {
  addEventListener() {}, removeEventListener() {},
  setInterval(callback) { poll = callback; return 1; }, clearInterval() {},
  sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
};
globalThis.document = {
  visibilityState: "visible", addEventListener() {}, removeEventListener() {},
};
globalThis.fetch = async () => {
  probes++;
  return new Response(JSON.stringify({ chats: [{
    id: "synthetic-viewer", status: "completed", isStreaming: false,
    assistantCheckpointRevision: 9, lastSettledStreamId: "wrun_fixture",
  }] }));
};
const { useStreamRecovery } = await import("./app/sessions/[sessionId]/chats/[chatId]/hooks/use-stream-recovery.ts");
// A stale but renderable cached assistant tail. The one-shot mount detail
// fetch already failed, so the recovery hook receives a ready viewer.
useStreamRecovery({
  sessionId: "synthetic-session", chatId: "synthetic-viewer",
  status: "ready", isChatInFlight: false,
  hasAssistantRenderableContent: true, hasPendingTurn: false,
  retryChatStream() { retries++; return true; },
  onReconcileSnapshot(expected) {
    attempts.push({ now, expected });
    return attempts.length > 1;
  },
});
layouts.forEach((effect) => effect());
effects.forEach((effect) => effect());
for (let i = 0; i < 12; i++) {
  now += 2500; poll(); await new Promise(resolve => setTimeout(resolve, 0));
}
console.log(JSON.stringify({ probes, retries, attempts }));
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
    probes: 12,
    retries: 0,
    attempts: [
      {
        now: 102500,
        expected: {
          status: "completed",
          minimumRevision: 9,
          lastSettledStreamId: "wrun_fixture",
        },
      },
      {
        now: 112500,
        expected: {
          status: "completed",
          minimumRevision: 9,
          lastSettledStreamId: "wrun_fixture",
        },
      },
    ],
  });
});
