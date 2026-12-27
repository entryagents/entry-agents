import { describe, expect, test } from "bun:test";
import { isImeComposing } from "./ime-keyboard";

describe("IME keyboard composition", () => {
  test("native composition flag and boundary key code protect candidate selection", () => {
    for (const keyCode of [13, 27, 38, 40, 9, 229]) {
      expect(isImeComposing({ isComposing: true, keyCode })).toBe(true);
    }
    expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true);
  });

  test("ordinary Enter, Escape, arrows and Tab still reach their shortcuts", () => {
    for (const keyCode of [0, 13, 27, 38, 40, 9]) {
      expect(isImeComposing({ isComposing: false, keyCode })).toBe(false);
    }
  });
});
