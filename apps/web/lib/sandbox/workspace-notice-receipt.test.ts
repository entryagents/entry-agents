import { expect, test } from "bun:test";
import {
  acceptWorkspaceNoticeReceipt,
  readWorkspaceNoticeReceipt,
  shouldClearWorkspaceRecoveryNotice,
} from "./workspace-notice-receipt";
const failure = {
  sessionId: "session",
  lifecycleVersion: 3,
  failedAt: 100,
  workspaceStatus: "WORKSPACE_RECOVERY_REQUIRED",
};
const current = {
  sessionId: "session",
  lifecycleVersion: 4,
  blocked: false,
  requestedAt: 101,
};
test("a fresh unblocked new generation dismisses only the stale local recovery notice", () => {
  expect(shouldClearWorkspaceRecoveryNotice(failure, current, "session")).toBe(
    true,
  );
  expect(
    shouldClearWorkspaceRecoveryNotice(
      { ...failure, workspaceStatus: "WORKSPACE_SETUP_IN_PROGRESS" },
      current,
      "session",
    ),
  ).toBe(true);
});
test("stale, failed, ambiguous or other-session receipts cannot dismiss the notice", () => {
  for (const receipt of [
    null,
    { ...current, blocked: true },
    { ...current, lifecycleVersion: 3 },
    { ...current, lifecycleVersion: 2 },
    { ...current, requestedAt: 99 },
    { ...current, requestedAt: 100 },
    { ...current, sessionId: "other" },
  ])
    expect(
      shouldClearWorkspaceRecoveryNotice(failure, receipt, "session"),
    ).toBe(false);
  expect(shouldClearWorkspaceRecoveryNotice(failure, current, "other")).toBe(
    false,
  );
});
test("payment, capacity and GitHub action notices remain even after lifecycle changes", () => {
  for (const code of [
    "PLAN_BALANCE_EXHAUSTED",
    "SANDBOX_CAP_REACHED",
    "SANDBOX_CONCURRENCY_LIMIT_REACHED",
  ])
    expect(
      shouldClearWorkspaceRecoveryNotice(
        { ...failure, code },
        current,
        "session",
      ),
    ).toBe(false);
  expect(
    shouldClearWorkspaceRecoveryNotice(
      { ...failure, workspaceStatus: "SANDBOX_CONCURRENCY_LIMIT_REACHED" },
      current,
      "session",
    ),
  ).toBe(false);
  expect(
    shouldClearWorkspaceRecoveryNotice(
      { ...failure, workspaceStatus: "SANDBOX_ADMISSION_RECOVERY_REQUIRED" },
      current,
      "session",
    ),
  ).toBe(false);
  expect(
    shouldClearWorkspaceRecoveryNotice(
      { ...failure, actionUrl: "/settings" },
      current,
      "session",
    ),
  ).toBe(false);
});
test("missing/old deployment fields and malformed or unrelated receipts fail closed", () => {
  for (const data of [
    null,
    {},
    { noticeReceipt: { ...current, sessionId: "other" } },
    { noticeReceipt: { ...current, lifecycleVersion: "4" } },
    { noticeReceipt: { ...current, blocked: "false" } },
    { noticeReceipt: { ...current, lifecycleVersion: -1 } },
  ])
    expect(readWorkspaceNoticeReceipt(data, "session", 101)).toBeNull();
  expect(
    readWorkspaceNoticeReceipt({ noticeReceipt: current }, "session", 101),
  ).toEqual(current);
});
test("late response older than accepted generation or request is ignored", () => {
  for (const next of [
    { ...current, lifecycleVersion: 3, requestedAt: 102 },
    { ...current, requestedAt: 100 },
    { ...current, requestedAt: 101 },
  ])
    expect(acceptWorkspaceNoticeReceipt(current, next)).toBe(current);
  const next = { ...current, lifecycleVersion: 5, requestedAt: 102 };
  expect(acceptWorkspaceNoticeReceipt(current, next)).toBe(next);
});
