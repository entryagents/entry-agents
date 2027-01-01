import { describe, expect, test } from "bun:test";
import {
  claimModelCreditNotice,
  createModelCreditToastOwnership,
  getModelCreditNotice,
  resolveModelCreditUsageDisplay,
  type ModelCreditValues,
} from "./model-credit-notice";

const values: ModelCreditValues = {
  accountId: "fixture-user",
  planId: "builder_monthly",
  creditBalanceCents: 1000,
  dealsUpdatedAt: "2026-12-27T21:01:00Z",
  byModel: { astra: 0.5, flash: 3, standard: 1, free: 0 },
};

function notice(
  overrides: Partial<ModelCreditValues> = {},
  model = "astra",
  account = values.accountId,
) {
  return getModelCreditNotice(
    { ...values, ...overrides },
    account,
    model,
    model,
  );
}

function storageFixture() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
  };
}

describe("authoritative model credit notices", () => {
  test("uses actual remaining balance, not a plan grant, and labels shared model-price usage", () => {
    for (const [planId, creditBalanceCents, face, worth] of [
      ["sprint_weekly", 120, "$1.20", "$0.60"],
      ["sprint_monthly", 240, "$2.40", "$1.20"],
      ["builder_weekly", 200, "$2.00", "$1.00"],
      ["builder_monthly", 320, "$3.20", "$1.60"],
      // Purchased credits can make the balance larger than the plan's grant.
      ["scale_weekly", 1700, "$17.00", "$8.50"],
      ["scale_monthly", 3000, "$30.00", "$15.00"],
      ["builder_monthly", 0, "$0.00", "$0.00"],
    ] as const) {
      const result = notice({ planId, creditBalanceCents })!;
      expect(result.title).toBe("astra · 0.5× model value");
      expect(result.short).toBe(
        `Remaining ${face} credit → up to ${worth} model-price usage`,
      );
      expect(result.description).toContain(
        "2× credit debit. Shared balance and usage limits still apply.",
      );
    }
    expect(notice({}, "flash")?.short).toContain("$30.00");
    expect(notice({ creditBalanceCents: 320 }, "flash")?.short).toBe(
      "Remaining $3.20 credit → up to $9.60 model-price usage",
    );
  });

  test("uses the decimal tariff exactly while conservatively flooring real fractional cents", () => {
    const cases = [
      [50, 0.58, "$0.29"],
      [100, 1.15, "$1.15"],
      [100, 2.3, "$2.30"],
      [320, 3, "$9.60"],
      [320, 0.5, "$1.60"],
      [51, 0.58, "$0.29"],
      [100, Number("0.5799999999999999"), "$0.57"],
      [100, Number("1.1499999999999997"), "$1.14"],
      [3, 0.3333333333333333, "less than $0.01"],
      [1, 0.05, "less than $0.01"],
      [20, 0.05, "$0.01"],
      [10, 20, "$2.00"],
      [10000000, 1e-7, "$0.01"],
      [1, 1e-7, "less than $0.01"],
      [0, 1e-7, "$0.00"],
    ] as const;
    for (const [creditBalanceCents, multiplier, worth] of cases) {
      const result = notice({
        creditBalanceCents,
        byModel: { astra: multiplier },
      });
      expect(result?.short).toEndWith(`up to ${worth} model-price usage`);
    }
    expect(
      notice({
        creditBalanceCents: Number.MAX_SAFE_INTEGER,
        byModel: { astra: 20 },
      }),
    ).toBeNull();
    expect(
      notice({
        creditBalanceCents: 1,
        byModel: { astra: Number.MIN_VALUE },
      }),
    ).toBeNull();
  });

  test("prints exact integer cents throughout the accepted synthetic safe-integer range", () => {
    // Actual account balances are bounded by the database integer type.
    // Synthetic safe integers accepted by the notice must not display a
    // rounded-up cent when dividing by 100 loses precision.
    expect(
      notice({
        creditBalanceCents: Number.MAX_SAFE_INTEGER - 12,
        byModel: { astra: 1 },
      })?.short,
    ).toBe(
      "Remaining $90,071,992,547,409.79 credit → up to $90,071,992,547,409.79 model-price usage",
    );
    expect(
      notice({
        creditBalanceCents: 3002399751580329,
        byModel: { astra: 3 },
      })?.short,
    ).toBe(
      "Remaining $30,023,997,515,803.29 credit → up to $90,071,992,547,409.87 model-price usage",
    );
    expect(
      notice({
        creditBalanceCents: Number.MAX_SAFE_INTEGER,
        byModel: { astra: 1 },
      })?.short,
    ).toBe(
      "Remaining $90,071,992,547,409.91 credit → up to $90,071,992,547,409.91 model-price usage",
    );
  });

  test("no fabricated quote on absent, mismatched, standard, free or invalid values", () => {
    expect(notice({}, "astra", "different-account")).toBeNull();
    expect(notice({}, "unknown")).toBeNull();
    expect(notice({}, "standard")?.short).toContain("$10.00 model-price usage");
    expect(notice({}, "free")?.description).toContain(
      "No model credit is charged",
    );
    for (const multiplier of [-1, Infinity, NaN, 21]) {
      expect(notice({ byModel: { astra: multiplier } })).toBeNull();
    }
    expect(notice({ creditBalanceCents: -1 })).toBeNull();
    expect(notice({ creditBalanceCents: Infinity })).toBeNull();
    expect(notice({ creditBalanceCents: 1.5 })).toBeNull();
    expect(notice({ creditBalanceCents: undefined })).toBeNull();
    expect(notice({ creditBalanceCents: NaN })).toBeNull();
    expect(notice({ creditBalanceCents: 0 }, "free")?.description).toContain(
      "No model credit is charged",
    );
    expect(notice({ creditBalanceCents: 0 }, "standard")?.short).toContain(
      "$0.00 model-price usage",
    );
    expect(
      notice({ creditBalanceCents: 51, byModel: { astra: 0.5 } })?.short,
    ).toContain("$0.25");
    expect(
      notice({ creditBalanceCents: 1, byModel: { astra: 0.5 } })?.short,
    ).toContain("less than $0.01");
  });

  test("once per account, actual model and effective tariff across remounts", () => {
    const storage = storageFixture();
    const memory = new Map<string, string>();
    const astra = notice()!;
    expect(claimModelCreditNotice(astra, memory, storage)).toBe(true);
    expect(claimModelCreditNotice(astra, memory, storage)).toBe(false);
    expect(claimModelCreditNotice(astra, new Map(), storage)).toBe(false);
    expect(
      claimModelCreditNotice(
        notice({ dealsUpdatedAt: "unrelated-update" })!,
        new Map(),
        storage,
      ),
    ).toBe(false);
    for (const creditBalanceCents of [320, 0, 1700]) {
      const changedBalance = notice({ creditBalanceCents })!;
      expect(changedBalance.fingerprint).toBe(astra.fingerprint);
      expect(
        claimModelCreditNotice(changedBalance, memory, storage, true),
      ).toBe(false);
      expect(claimModelCreditNotice(changedBalance, new Map(), storage)).toBe(
        false,
      );
    }
    expect(
      claimModelCreditNotice(
        notice({ planId: "scale_monthly" })!,
        memory,
        storage,
      ),
    ).toBe(true);
    const updated = notice({ byModel: { astra: 0.6 } })!;
    expect(claimModelCreditNotice(updated, memory, storage)).toBe(true);
    expect(claimModelCreditNotice(notice({}, "flash")!, memory, storage)).toBe(
      true,
    );
    expect(
      claimModelCreditNotice(
        notice({ accountId: "other" }, "astra", "other")!,
        memory,
        storage,
      ),
    ).toBe(true);
    const restored = notice({ byModel: { astra: 1 } })!;
    expect(claimModelCreditNotice(restored, memory, storage)).toBe(true);
    expect(claimModelCreditNotice(astra, memory, storage)).toBe(true);
  });

  test("ordinary and free models announce once only when deliberately chosen, or a known rate changes", () => {
    const storage = storageFixture();
    const memory = new Map<string, string>();
    for (const id of ["standard", "free"]) {
      const current = notice({}, id)!;
      expect(claimModelCreditNotice(current, memory, storage)).toBe(false);
      expect(claimModelCreditNotice(current, memory, storage, true)).toBe(true);
      expect(claimModelCreditNotice(current, memory, storage, true)).toBe(
        false,
      );
    }
    const changed = notice({ byModel: { astra: 0 } })!;
    expect(claimModelCreditNotice(changed, memory, storage, false, true)).toBe(
      true,
    );
  });

  test("storage unavailable or corrupted does not break selection", () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: () => {
        throw new Error("disabled");
      },
      setItem: () => {
        throw new Error("disabled");
      },
    };
    expect(claimModelCreditNotice(notice()!, memory, storage)).toBe(true);
    expect(claimModelCreditNotice(notice()!, memory, storage)).toBe(false);
    expect(
      claimModelCreditNotice(
        notice({ byModel: { astra: 0.7 } })!,
        memory,
        storage,
      ),
    ).toBe(true);
    expect(
      claimModelCreditNotice(notice()!, new Map(), {
        ...storage,
        getItem: () => "{",
      }),
    ).toBe(true);
  });
});

describe("model credit toast ownership", () => {
  test("account transition and sign-out dismiss only prior principal; stale selector cleanup cannot dismiss replacement", () => {
    let dismissed = 0;
    const ownership = createModelCreditToastOwnership(() => {
      dismissed += 1;
    });
    const first = Symbol("first");
    const second = Symbol("second");
    const replacement = Symbol("replacement");
    ownership.claim("account-a", first);
    ownership.accountTransition("account-a", "account-a");
    expect(dismissed).toBe(0);
    ownership.accountTransition("account-a", "account-b");
    expect(dismissed).toBe(1);
    ownership.claim("account-b", second);
    ownership.accountTransition("account-a", null);
    ownership.unmount(first);
    expect(dismissed).toBe(1);
    ownership.claim("account-b", replacement);
    ownership.unmount(second);
    expect(dismissed).toBe(1);
    ownership.accountTransition("account-b", null);
    expect(dismissed).toBe(2);
    ownership.unmount(replacement);
    expect(dismissed).toBe(2);
    ownership.claim("account-c", first);
    ownership.unmount(first);
    expect(dismissed).toBe(3);
  });
});

describe("independent model and billing receipt display", () => {
  const billing = {
    userId: "fixture-user",
    plan: "builder_monthly",
    creditBalanceCents: 1000,
  };
  test("same account and plan show quote only for equal current spendable balance", () => {
    const quote = notice()!;
    expect(resolveModelCreditUsageDisplay(quote, billing)).toEqual({
      showNotice: true,
      showQuote: true,
    });
    for (const creditBalanceCents of [
      0,
      120,
      1100,
      undefined,
      NaN,
      Infinity,
      3.5,
    ]) {
      expect(
        resolveModelCreditUsageDisplay(quote, {
          ...billing,
          creditBalanceCents,
        }),
      ).toEqual({ showNotice: true, showQuote: false });
    }
    expect(resolveModelCreditUsageDisplay(quote, undefined)).toEqual({
      showNotice: true,
      showQuote: false,
    });
    expect(
      resolveModelCreditUsageDisplay(notice({ creditBalanceCents: 0 })!, {
        ...billing,
        creditBalanceCents: -50,
      }),
    ).toEqual({ showNotice: true, showQuote: true });
  });
  test("different account, plan, or malformed plan cannot show a stale rate", () => {
    const quote = notice()!;
    for (const receipt of [
      { ...billing, userId: "other" },
      { ...billing, plan: "free" },
      { ...billing, plan: "unknown" },
      { ...billing, plan: undefined },
      { ...billing, userId: undefined },
    ]) {
      expect(resolveModelCreditUsageDisplay(quote, receipt)).toEqual({
        showNotice: false,
        showQuote: false,
      });
    }
    const legacy = notice({ planId: "entry" })!;
    expect(
      resolveModelCreditUsageDisplay(legacy, { ...billing, plan: "goat" }),
    ).toEqual({ showNotice: true, showQuote: true });
  });
  test("failed refresh retains negative plan evidence, never authorizes money", () => {
    const quote = notice()!;
    expect(resolveModelCreditUsageDisplay(quote, billing, false)).toEqual({
      showNotice: true,
      showQuote: false,
    });
    for (const receipt of [
      { ...billing, plan: "free" },
      { ...billing, userId: "other" },
      { ...billing, plan: "unknown" },
      undefined,
    ]) {
      expect(resolveModelCreditUsageDisplay(quote, receipt, false)).toEqual({
        showNotice: false,
        showQuote: false,
      });
      expect(
        resolveModelCreditUsageDisplay(notice({}, "free")!, receipt, false),
      ).toEqual({
        showNotice: false,
        showQuote: false,
      });
    }
  });
  test("zero-cost rate shows no balance quote; only matching plan keeps known free rate", () => {
    const free = notice({}, "free")!;
    expect(resolveModelCreditUsageDisplay(free, undefined)).toEqual({
      showNotice: true,
      showQuote: true,
    });
    expect(
      resolveModelCreditUsageDisplay(free, {
        ...billing,
        creditBalanceCents: 12,
      }),
    ).toEqual({ showNotice: true, showQuote: true });
    expect(
      resolveModelCreditUsageDisplay(free, { ...billing, plan: "free" }),
    ).toEqual({ showNotice: false, showQuote: false });
    expect(resolveModelCreditUsageDisplay(null, billing)).toEqual({
      showNotice: false,
      showQuote: false,
    });
  });
});
