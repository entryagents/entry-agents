import { describe, expect, mock, test } from "bun:test";
import { createVercelTokenAttemptGate } from "./token-attempt-gate";

describe("Vercel OAuth attempt gate", () => {
  test("repeated get failures and immediate fallback refresh are suppressed until cooldown", async () => {
    let now = 10;
    const onFailure = mock(() => {});
    const get = mock(async () => {
      throw new Error("failed to get a valid token");
    });
    const refresh = mock(async () => "new");
    const gate = createVercelTokenAttemptGate<string>({
      now: () => now,
      cooldownMs: 1000,
      onFailure,
    });
    expect(await gate.run("acct:1", "get", get)).toBeNull();
    for (let i = 0; i < 333; i++) {
      expect(await gate.run("acct:1", "get", get)).toBeNull();
      expect(await gate.run("acct:1", "refresh", refresh)).toBeNull();
    }
    expect(get).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledTimes(1);
    now += 1000;
    expect(await gate.run("acct:1", "refresh", refresh)).toBe("new");
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  test("one in-flight proactive token attempt serves concurrent callers", async () => {
    let release!: (value: string | null) => void;
    const get = mock(
      () =>
        new Promise<string | null>((resolve) => {
          release = resolve;
        }),
    );
    const gate = createVercelTokenAttemptGate<string>();
    const first = gate.run("acct:1", "get", get);
    const second = gate.run("acct:1", "get", get);
    await Promise.resolve();
    release("current");
    expect(await Promise.all([first, second])).toEqual(["current", "current"]);
    expect(get).toHaveBeenCalledTimes(1);
    const later = mock(async () => "new");
    expect(await gate.run("acct:1", "get", later)).toBe("new");
    expect(later).toHaveBeenCalledTimes(1);
  });
  test("new account version or separate user is not suppressed", async () => {
    const gate = createVercelTokenAttemptGate<string>();
    const fail = mock(async () => null);
    const success = mock(async () => "token");
    expect(await gate.run("acct:1", "get", fail)).toBeNull();
    expect(await gate.run("acct:2", "get", success)).toBe("token");
    expect(await gate.run("different:1", "get", success)).toBe("token");
  });
  test("forced refresh failure cannot block access-token reads", async () => {
    const gate = createVercelTokenAttemptGate<string>();
    const refresh = mock(async () => null);
    const get = mock(async () => "still-valid");
    expect(await gate.run("acct:1", "refresh", refresh)).toBeNull();
    expect(await gate.run("acct:1", "get", get)).toBe("still-valid");
    expect(await gate.run("acct:1", "refresh", refresh)).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  test("force refresh waits for the in-flight get, then coalesces concurrent refreshes", async () => {
    let release!: (value: string | null) => void;
    const get = mock(
      () =>
        new Promise<string | null>((resolve) => {
          release = resolve;
        }),
    );
    const refresh = mock(async () => "fresh");
    const gate = createVercelTokenAttemptGate<string>();
    const first = gate.run("acct:1", "get", get);
    const a = gate.run("acct:1", "refresh", refresh);
    const b = gate.run("acct:1", "refresh", refresh);
    await Promise.resolve();
    release("old");
    expect(await first).toBe("old");
    expect(await Promise.all([a, b])).toEqual(["fresh", "fresh"]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
