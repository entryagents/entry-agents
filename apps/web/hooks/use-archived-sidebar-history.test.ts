import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Test the actual hook in an isolated synthetic browser lifecycle. The
// mocked fetch intentionally resolves old requests even after abort.
test("archive reopen refreshes equal-count membership and ignores stale scoped responses", () => {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
import { mock } from "bun:test";
const slots = [], effects = [];
let cursor = 0;
const same = (a, b) => a?.length === b?.length && a.every((v, i) => Object.is(v, b[i]));
mock.module("react", () => ({
  useState(value) {
    const i = cursor++;
    if (!slots[i]) slots[i] = { value, set(next) { slots[i].value = typeof next === "function" ? next(slots[i].value) : next; } };
    return [slots[i].value, slots[i].set];
  },
  useRef(value) {
    const i = cursor++;
    return slots[i] ??= { current: value };
  },
  useCallback(fn, deps) {
    const i = cursor++;
    if (!same(slots[i]?.deps, deps)) slots[i] = { fn, deps };
    return slots[i].fn;
  },
  useLayoutEffect(fn, deps) {
    const i = cursor++;
    if (!same(slots[i]?.deps, deps)) effects.push(() => {
      slots[i]?.cleanup?.();
      slots[i] = { deps, cleanup: fn() };
    });
  },
}));
const requests = [];
globalThis.fetch = (url, init) => new Promise(resolve => requests.push({ url, init, resolve }));
const { useArchivedSidebarHistory } = await import("./hooks/use-archived-sidebar-history.ts");
let params = { userId: "fixture-owner", activeSessionId: "session-A", showArchived: false, archivedCount: 1 };
function render(next = {}) {
  params = { ...params, ...next };
  cursor = 0;
  const view = useArchivedSidebarHistory(params);
  effects.splice(0).forEach(effect => effect());
  return view;
}
async function finish(index, ids, userId = "fixture-owner", hasMore = false) {
  requests[index].resolve(new Response(JSON.stringify({
    userId, sessions: ids.map(id => ({ id, kind: "interactive", status: "archived" })),
    archivedCount: params.archivedCount, pagination: { hasMore },
  })));
  await new Promise(resolve => setTimeout(resolve, 0));
}
function ids() { return render().archivedSessions.map(row => row.id); }
const observations = [];
render();
render({ showArchived: true });
await finish(0, ["A"], "fixture-owner", true);
observations.push([requests.length, ids()]);
// Explicit pagination still appends uniquely, no second fetch while pending.
const first = render();
void first.fetchArchivedSessionsPage({ offset: 1, replace: false });
void first.fetchArchivedSessionsPage({ offset: 1, replace: false });
await finish(1, ["A", "older"]);
observations.push([requests.length, ids()]);
render({ showArchived: false });
render({ showArchived: true });
await finish(2, ["B"]);
observations.push([requests.length, ids()]);
// Reopening while the older request is in flight: it cannot publish.
render({ showArchived: false });
render({ showArchived: true });
render({ showArchived: false });
render({ showArchived: true });
const closedAborted = requests[3].init.signal.aborted;
await finish(4, ["C"]);
await finish(3, ["obsolete"]);
observations.push([requests.length, ids()]);
// A scope change aborts an earlier request and prevents old account data
// from returning into the new viewer.
render({ activeSessionId: "session-B" });
render({ userId: "other-owner" });
const scopeAborted = requests[5].init.signal.aborted;
const afterOwnerSwitch = ids();
await finish(6, ["D"], "other-owner");
await finish(5, ["old-owner"], "fixture-owner");
observations.push([requests.length, ids()]);
// Actual count change refreshes; repeated identical renders don't poll.
render({ archivedCount: 2 });
await finish(7, ["D", "E"], "other-owner");
observations.push([requests.length, ids()]);
render(); render();
observations.push([requests.length, ids()]);
console.log(JSON.stringify({ observations, closedAborted, scopeAborted, afterOwnerSwitch, noStore: requests.every(r => r.init.cache === "no-store") }));
`,
    ],
    {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    observations: [
      [1, ["A"]],
      [2, ["A", "older"]],
      [3, ["B"]],
      [5, ["C"]],
      [7, ["D"]],
      [8, ["D", "E"]],
      [8, ["D", "E"]],
    ],
    closedAborted: true,
    scopeAborted: true,
    afterOwnerSwitch: [],
    noStore: true,
  });
});
