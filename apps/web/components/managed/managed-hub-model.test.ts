import { describe, expect, test } from "bun:test";
import {
  automationRowActions,
  canEditReviewToggle,
  canRequestReview,
  canSaveReviewSettings,
  formatManagedDuration,
  managedRunStatus,
} from "./managed-hub-model";

describe("managed hub presentation cannot loosen action gating", () => {
  test("all 24 combinations preserve the prior automation row policy", () => {
    for (const allowed of [false, true]) {
      for (const status of ["active", "paused", "auto_paused"] as const) {
        for (const busy of [false, true]) {
          for (const hasActiveRun of [false, true]) {
            const actions = automationRowActions({
              allowed,
              status,
              busy,
              hasActiveRun,
            });
            expect(actions.run).toBe(!(!allowed || busy || hasActiveRun));
            expect(actions.toggle).toBe(
              !(busy || (!allowed && status !== "active")),
            );
            expect(actions.edit).toBe(
              !(busy || (!allowed && status === "active")),
            );
            expect(actions.delete).toBe(
              !(busy || status === "active" || hasActiveRun),
            );
          }
        }
      }
    }
  });

  test("denied users can pause an active schedule, and safely edit/delete inactive ones, never run or resume", () => {
    expect(
      automationRowActions({
        allowed: false,
        status: "active",
        busy: false,
        hasActiveRun: false,
      }),
    ).toEqual({ run: false, toggle: true, edit: false, delete: false });
    expect(
      automationRowActions({
        allowed: false,
        status: "paused",
        busy: false,
        hasActiveRun: false,
      }),
    ).toEqual({ run: false, toggle: false, edit: true, delete: true });
    expect(
      automationRowActions({
        allowed: false,
        status: "paused",
        busy: false,
        hasActiveRun: true,
      }).delete,
    ).toBe(false);
  });

  test("review request requires paid access, valid PR, no duplicate active run and an open, draft, or not-yet-resolved PR", () => {
    const base = {
      allowed: true,
      prNumber: 42,
      triggering: false,
      hasActiveRun: false,
    };
    for (const prState of [undefined, "open", "draft"])
      expect(canRequestReview({ ...base, prState })).toBe(true);
    for (const prState of ["closed", "merged", ""])
      expect(canRequestReview({ ...base, prState })).toBe(false);
    expect(canRequestReview({ ...base, allowed: false })).toBe(false);
    expect(canRequestReview({ ...base, prNumber: null })).toBe(false);
    expect(canRequestReview({ ...base, prNumber: -3 })).toBe(false);
    expect(canRequestReview({ ...base, triggering: true })).toBe(false);
    expect(canRequestReview({ ...base, hasActiveRun: true })).toBe(false);
  });

  test("denied review settings can disable both billable triggers but never re-enable one", () => {
    for (const field of ["enabled", "triggerOnMention"]) {
      expect(canEditReviewToggle(false, field, true)).toBe(true);
      expect(canEditReviewToggle(false, field, false)).toBe(false);
      expect(canEditReviewToggle(true, field, false)).toBe(true);
    }
    expect(canSaveReviewSettings(false, true, false, false)).toBe(false);
    expect(canSaveReviewSettings(false, false, true, false)).toBe(false);
    expect(canSaveReviewSettings(false, false, false, false)).toBe(true);
    expect(canSaveReviewSettings(true, true, true, false)).toBe(true);
    expect(canSaveReviewSettings(true, false, false, true)).toBe(false);
  });
});
test("both hubs share concise, non-misleading status and duration readouts", () => {
  expect(managedRunStatus("skipped_insufficient_credits")).toEqual({
    label: "Skipped · no credits",
    tone: "warning",
  });
  expect(managedRunStatus("running")).toEqual({
    label: "Running",
    tone: "warning",
  });
  expect(managedRunStatus("failed").tone).toBe("error");
  expect(managedRunStatus("completed").tone).toBe("success");
  expect(formatManagedDuration(42000)).toBe("42s");
  expect(formatManagedDuration(93000)).toBe("1m 33s");
  expect(formatManagedDuration(null)).toBeNull();
  expect(formatManagedDuration(59950)).toBe("1m");
  expect(formatManagedDuration(0)).toBe("0ms");
});
