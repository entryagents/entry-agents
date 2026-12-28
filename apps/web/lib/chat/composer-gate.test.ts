import { describe, expect, test } from "bun:test";
import { resolveComposerGate, showHeaderContext } from "./composer-gate";

describe("account status and Context placement", () => {
  const unavailable = {
    blocked: true,
    kind: null,
    reason: "Account usage is temporarily unavailable.",
  } as const;
  const paid = {
    blocked: true,
    kind: "paid",
    reason: "Out of credit",
  } as const;
  const free = {
    blocked: true,
    kind: "free",
    reason: "Free tier ended",
  } as const;
  const killSwitch = { enabled: false, reason: "Free access paused" } as const;
  const paidModel = { reason: "Choose a free model" };
  test("transport or failed account lookup remains a send gate, not a confirmed limit", () => {
    expect(resolveComposerGate(null, unavailable, null)).toEqual({
      reason: "Usage check unavailable",
      transient: true,
    });
    expect(resolveComposerGate(killSwitch, unavailable, paidModel)).toEqual({
      reason: killSwitch.reason,
    });
    expect(resolveComposerGate(null, paid, paidModel)).toEqual({
      reason: paid.reason,
    });
    expect(resolveComposerGate(null, free, paidModel)).toEqual({
      reason: free.reason,
    });
    expect(resolveComposerGate(null, null, paidModel)).toEqual(paidModel);
    expect(
      resolveComposerGate(null, { ...paid, blocked: false }, null),
    ).toBeNull();
  });
  test("temporary usage checks do not move Context; genuinely read-only chats retain access", () => {
    const props = { archived: false, archivedReview: false };
    expect(
      showHeaderContext({
        ...props,
        gate: resolveComposerGate(null, unavailable, null),
      }),
    ).toBe(false);
    expect(showHeaderContext({ ...props, gate: null })).toBe(false);
    expect(
      showHeaderContext({
        ...props,
        gate: resolveComposerGate(null, paid, null),
      }),
    ).toBe(true);
    expect(showHeaderContext({ ...props, archived: true, gate: null })).toBe(
      true,
    );
    expect(
      showHeaderContext({ ...props, archivedReview: true, gate: null }),
    ).toBe(true);
  });
});
