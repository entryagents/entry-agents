import { describe, expect, test } from "bun:test";
import { configureBoxdIdlePolicy } from "./idle-policy.ts";

const expected = { suspendAfter: 180, hibernateAfter: 180 };
const defaultIdle = { suspendAfter: 0, hibernateAfter: 240 };

function fixture(
  initial: Record<"suspendAfter" | "hibernateAfter", number> = defaultIdle,
  options?: {
    suspendNoop?: boolean;
    hibernateNoop?: boolean;
    suspendFail?: boolean;
    hibernateLostAck?: boolean;
  },
) {
  const observed = { ...initial };
  const calls: string[] = [];
  const warnings: string[] = [];
  const api = {
    setAutoSuspendTimeout: async (id: string, seconds: number) => {
      calls.push(`suspend:${id}:${seconds}`);
      if (options?.suspendFail) throw new Error("sensitive provider error");
      if (!options?.suspendNoop) observed.suspendAfter = seconds;
    },
    setAutoHibernateTimeout: async (id: string, seconds: number) => {
      calls.push(`hibernate:${id}:${seconds}`);
      if (!options?.hibernateNoop) observed.hibernateAfter = seconds;
      if (options?.hibernateLostAck)
        throw new Error("sensitive lost acknowledgement");
    },
  };
  return {
    observed,
    calls,
    warnings,
    run: () =>
      configureBoxdIdlePolicy(
        api,
        { id: "workspace-fixture", idle: { ...observed } },
        expected,
        (warning) => warnings.push(warning),
      ),
  };
}

describe("Boxd provider idle policy", () => {
  test("does nothing when the authoritative observed values already match", async () => {
    const f = fixture(expected);
    await f.run();
    expect(f.calls).toEqual([]);
    expect(f.warnings).toEqual([]);
  });

  test("updates only mismatched timers on the exact observed machine", async () => {
    const f = fixture({ suspendAfter: 180, hibernateAfter: 240 });
    await f.run();
    expect(f.calls).toEqual(["hibernate:workspace-fixture:180"]);
    expect(f.observed).toEqual(expected);
    expect(f.warnings).toEqual([]);
  });

  test("failed write warns but does not synchronously re-read or retry, or stop work", async () => {
    const f = fixture(undefined, { suspendFail: true });
    await f.run();
    expect(f.calls).toEqual([
      "suspend:workspace-fixture:180",
      "hibernate:workspace-fixture:180",
    ]);
    expect(f.warnings).toHaveLength(1);
    expect(f.warnings[0]).toContain("timers=suspendAfter");
    expect(f.warnings[0]).not.toContain("sensitive");
    expect(f.observed).toEqual({ suspendAfter: 0, hibernateAfter: 180 });
  });

  test("lost acknowledgement never prompts an unverified repeat on next observation", async () => {
    const f = fixture(undefined, { hibernateLostAck: true });
    await f.run();
    await f.run();
    expect(f.calls).toEqual([
      "suspend:workspace-fixture:180",
      "hibernate:workspace-fixture:180",
    ]);
    expect(f.warnings).toHaveLength(1);
    expect(f.warnings[0]).toContain("timers=hibernateAfter");
    expect(f.warnings[0]).not.toContain("sensitive");
  });

  test("a successful RPC without effect remains eligible on a later full connect", async () => {
    const f = fixture(undefined, { suspendNoop: true });
    await f.run();
    expect(f.calls.filter((call) => call.startsWith("suspend"))).toHaveLength(
      1,
    );
    await f.run();
    expect(f.calls.filter((call) => call.startsWith("suspend"))).toHaveLength(
      2,
    );
    expect(f.calls.filter((call) => call.startsWith("hibernate"))).toHaveLength(
      1,
    );
  });

  test("both failures share one bounded warning without provider payloads", async () => {
    const f = fixture(undefined, { suspendFail: true, hibernateLostAck: true });
    await f.run();
    expect(f.calls).toHaveLength(2);
    expect(f.warnings).toHaveLength(1);
    expect(f.warnings[0]).toContain("timers=suspendAfter,hibernateAfter");
    expect(f.warnings[0]).not.toContain("sensitive");
  });
});
