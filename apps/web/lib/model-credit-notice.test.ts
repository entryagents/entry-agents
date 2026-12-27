import { describe, expect, test } from "bun:test";
import {
  claimModelCreditNotice,
  getModelCreditNotice,
  type ModelCreditValues,
} from "./model-credit-notice";

const values: ModelCreditValues = {
  accountId: "fixture-user",
  planId: "builder_monthly",
  creditGrantCents: 1000,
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
  test("uses actual full grant for every tier and labels shared model-price usage", () => {
    for (const [planId, creditGrantCents, face, worth] of [
      ["sprint_weekly", 150, "$1.50", "$0.75"],
      ["sprint_monthly", 400, "$4.00", "$2.00"],
      ["builder_weekly", 350, "$3.50", "$1.75"],
      ["builder_monthly", 1000, "$10.00", "$5.00"],
      ["scale_weekly", 800, "$8.00", "$4.00"],
      ["scale_monthly", 2500, "$25.00", "$12.50"],
    ] as const) {
      const result = notice({ planId, creditGrantCents })!;
      expect(result.title).toBe("astra · 0.5× model value");
      expect(result.short).toBe(
        `Full ${face} plan credit buys up to ${worth} model-price usage`,
      );
      expect(result.description).toContain(
        "2× credit debit. Shared balance and usage limits still apply.",
      );
    }
    expect(notice({}, "flash")?.short).toContain("$30.00");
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
    expect(notice({ creditGrantCents: -1 })).toBeNull();
    expect(notice({ creditGrantCents: Infinity })).toBeNull();
    expect(
      notice({ creditGrantCents: 51, byModel: { astra: 0.5 } })?.short,
    ).toContain("$0.25");
    expect(
      notice({ creditGrantCents: 1, byModel: { astra: 0.5 } })?.short,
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
