import { describe, expect, test } from "bun:test";
import {
  catalogAvailability,
  compareCatalogModels,
  formatPrice,
  hasKnownBasePrices,
  isFree,
  type CatalogModel,
} from "./catalog-display";

function model(id: string, cost?: CatalogModel["cost"]): CatalogModel {
  return { id, name: id, availability: "enabled", cost };
}

describe("public model catalog", () => {
  test("unknown, malformed and zero prices are distinct", () => {
    for (const value of [undefined, null, NaN, Infinity, -1, "0"]) {
      expect(formatPrice(value)).toBe("—");
    }
    expect(formatPrice(0)).toBe("Free");
    expect(formatPrice(0.05)).toBe("$0.050/M");
    expect(formatPrice(0.000001)).not.toContain("0.0000/");
    expect(hasKnownBasePrices(model("partial", { output: 0 }))).toBe(false);
    expect(isFree(model("partial", { output: 0 }))).toBe(false);
  });

  test("unknown or partial pricing sorts after known rates", () => {
    const rows = [
      model("unknown"),
      model("partial", { output: 0 }),
      model("expensive", { input: 2, output: 4 }),
      model("cheap", { input: 0.1, output: 0.2 }),
      model("free", { input: 0, output: 0 }),
    ];
    expect(rows.sort(compareCatalogModels).map((row) => row.id)).toEqual([
      "free",
      "cheap",
      "expensive",
      "partial",
      "unknown",
    ]);
  });

  test("paid cache or tiered context must not be advertised as all free", () => {
    expect(isFree(model("free", { input: 0, output: 0 }))).toBe(true);
    expect(
      isFree(model("paid cache", { input: 0, output: 0, cache_read: 1 })),
    ).toBe(false);
    expect(
      isFree(
        model("tiered", {
          input: 0,
          output: 0,
          context_over_200k: { output: 1 },
        }),
      ),
    ).toBe(false);
  });

  test("disabled, enabled and unavailable lookup are distinct", () => {
    const ids = new Set(["enabled", "blocked"]);
    expect(catalogAvailability("enabled", ids, false)).toBe("enabled");
    expect(catalogAvailability("disabled", ids, false)).toBe("unavailable");
    expect(catalogAvailability("blocked", ids, true)).toBe("unavailable");
    expect(catalogAvailability("blocked", null, true)).toBe("unavailable");
    expect(catalogAvailability("enabled", null, false)).toBe("unknown");
  });
});
