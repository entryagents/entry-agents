import { expect, test } from "bun:test";
import { autosaveGcPlan, AUTOSAVE_GC_GRACE_MS } from "./autosave-gc-core";
const prefix = "workspaces/u/sessions/s/verified/autosave/vm/";
const item = (n: number, at: number) => ({
  key: prefix + String(n).padStart(36, "0") + ".tar.gz",
  bytes: 100,
  lastModified: new Date(at).toISOString(),
});
test("latest two, every DB reference and young objects are protected; only old superseded autosaves are candidates", () => {
  const now = 5 * AUTOSAVE_GC_GRACE_MS;
  const old = item(1, 1),
    referenced = item(2, 2),
    newest = item(3, now - 10),
    second = item(4, now - 20),
    young = item(5, now - 30);
  const cleanup = {
    ...old,
    key: "workspaces/u/sessions/s/verified/vm/123.tar.gz",
  };
  const plan = autosaveGcPlan(
    [old, referenced, newest, second, young, cleanup],
    new Set([referenced.key]),
    now,
  );
  expect(plan.candidates.map((o) => o.key)).toEqual([old.key]);
  expect(plan.protectedKeys).toContain(referenced.key);
  expect(plan.protectedKeys).toContain(young.key);
  expect(plan.candidates).not.toContain(cleanup);
});
