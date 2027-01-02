import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

test("recovery observation aborts late reads and preserves only current coherent responses", () => {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
import { readChatRecoveryObservation } from "./lib/chat/read-chat-recovery-observation.ts";
let calls = 0, bodyReads = 0, signal;
let current = true;
globalThis.fetch = async (_url, init) => {
  calls++;
  signal = init.signal;
  if (calls === 1) return {ok: false, json: async () => { bodyReads++; }};
  if (calls === 2) {
    current = false;
    return {ok: true, json: async () => { bodyReads++; }};
  }
  return new Response(JSON.stringify({revision: 9}));
};
const first = await readChatRecoveryObservation("/fixture", () => false);
const second = await readChatRecoveryObservation("/fixture", () => true);
const third = await readChatRecoveryObservation("/fixture", () => current);
const fourth = await readChatRecoveryObservation("/fixture", () => true);
let lateReject;
globalThis.fetch = async (_url, init) => {
  signal = init.signal;
  return new Promise((_resolve, reject) => { lateReject = reject; });
};
const timedOut = await readChatRecoveryObservation("/fixture", () => true, 5);
const aborted = signal.aborted;
lateReject(Error("fixture late rejection"));
await new Promise(resolve => setTimeout(resolve, 0));
console.log(JSON.stringify({ignored: [first, second, third, timedOut].every(x => x === undefined),
  calls, bodyReads, fourth, aborted}));
`,
    ],
    {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    ignored: true,
    calls: 3,
    bodyReads: 0,
    fourth: { revision: 9 },
    aborted: true,
  });
});
