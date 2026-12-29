import { expect, test } from "bun:test";
import { BillingActionScope } from "./billing-action-scope";

test("late checkout cannot redirect or unlock another account's request", async () => {
  const scope = new BillingActionScope();
  const deactivateOld = scope.activate("old");
  const old = scope.begin("checkout", "old")!;
  expect(old).toBeDefined();
  expect(scope.begin("checkout", "old")).toBeUndefined();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let redirects = 0;
  let oldUnlock = false;
  const lateResponse = gate.then(() => {
    if (scope.isCurrent(old)) redirects++;
    oldUnlock = scope.finish(old);
  });
  deactivateOld();
  const deactivateNew = scope.activate("new");
  const next = scope.begin("checkout", "new")!;
  release();
  await lateResponse;
  expect(redirects).toBe(0);
  expect(oldUnlock).toBe(false);
  expect(scope.isCurrent(next)).toBe(true);
  expect(scope.finish(next)).toBe(true);
  deactivateNew();
});

test("preference completion after unmount or reactivation cannot act, even same owner", () => {
  const scope = new BillingActionScope();
  const deactivate = scope.activate("owner");
  const old = scope.begin("preference", "owner")!;
  deactivate();
  expect(scope.isCurrent(old)).toBe(false);
  expect(scope.begin("preference", "owner")).toBeUndefined();
  const nextDeactivate = scope.activate("owner");
  const next = scope.begin("preference", "owner")!;
  // A late disposal from an earlier lifetime cannot invalidate the new one.
  deactivate();
  expect(scope.finish(old)).toBe(false);
  expect(scope.isCurrent(next)).toBe(true);
  expect(scope.begin("checkout", "different")).toBeUndefined();
  nextDeactivate();
  expect(scope.isCurrent(next)).toBe(false);
});
