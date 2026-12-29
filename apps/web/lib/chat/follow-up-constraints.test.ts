import { describe, expect, test } from "bun:test";
import {
  getFollowUpConstraints,
  isIsolatedRunSession,
} from "./follow-up-constraints";

const session = {
  id: "session",
  userId: "owner",
  readOnlyGithub: false,
  kind: "interactive" as const,
};
const run = { sessionId: "session", userId: "owner", executionMode: "sandbox" };

describe("isolated chat follow-up policy", () => {
  test("fork capability is isolated for both managed kinds and legacy read-only Github", () => {
    expect(isIsolatedRunSession(session)).toBe(false);
    expect(isIsolatedRunSession({ ...session, kind: "automation" })).toBe(true);
    expect(isIsolatedRunSession({ ...session, kind: "pr_review" })).toBe(true);
    expect(isIsolatedRunSession({ ...session, readOnlyGithub: true })).toBe(
      true,
    );
  });
  test("ordinary interactive launches are unchanged", () =>
    expect(getFollowUpConstraints(session)).toEqual({}));
  test("review follow-up retains read-only and sandbox-free policies", () =>
    expect(getFollowUpConstraints({ ...session, kind: "pr_review" })).toEqual({
      readOnlyGithub: true,
      sandboxFreeOnly: true,
    }));
  test("automation uses sandbox only for a matching originally sandbox-enabled run", () => {
    const automation = { ...session, kind: "automation" as const };
    expect(getFollowUpConstraints(automation, run)).toEqual({});
    expect(
      getFollowUpConstraints(automation, {
        ...run,
        executionMode: "sandbox_free",
      }),
    ).toEqual({ sandboxFreeOnly: true });
    expect(
      getFollowUpConstraints(automation, { ...run, userId: "other" }),
    ).toEqual({ sandboxFreeOnly: true });
    expect(
      getFollowUpConstraints(automation, { ...run, sessionId: "other" }),
    ).toEqual({ sandboxFreeOnly: true });
    expect(getFollowUpConstraints(automation)).toEqual({
      sandboxFreeOnly: true,
    });
  });
});
