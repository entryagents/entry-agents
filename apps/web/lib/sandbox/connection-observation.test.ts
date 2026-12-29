import { describe, expect, test } from "bun:test";
import {
  bindBoxdConnectionReceipt,
  retainBoxdOnMetadataNoSandbox,
} from "./connection-observation";

describe("Boxd metadata connection policy", () => {
  test("metadata cannot create proof; explicit successful creation proves exact generation", () => {
    expect(bindBoxdConnectionReceipt(null, "session", 7)).toBeNull();
    const bound = bindBoxdConnectionReceipt(
      { sessionId: "session", lifecycleVersion: 7 },
      "session",
      7,
    );
    expect(bound).toEqual({ sessionId: "session", lifecycleVersion: 7 });
    expect(bindBoxdConnectionReceipt(bound, "session", 7)).toEqual(bound);
    expect(bindBoxdConnectionReceipt(bound, "session", 8)).toBeNull();
    expect(bindBoxdConnectionReceipt(bound, "other", 7)).toBeNull();
    for (const version of [NaN, Infinity, -1, 1.1])
      expect(
        bindBoxdConnectionReceipt(
          { sessionId: "session", lifecycleVersion: 7 },
          "session",
          version,
        ),
      ).toBeNull();
  });
  test("only explicit absence can discard a retained local reference", () => {
    expect(retainBoxdOnMetadataNoSandbox({}, true)).toBe(true);
    expect(retainBoxdOnMetadataNoSandbox({}, false)).toBe(false);
    expect(
      retainBoxdOnMetadataNoSandbox({ boxdReferenceRetained: true }, false),
    ).toBe(true);
    expect(
      retainBoxdOnMetadataNoSandbox({ boxdReferenceRetained: false }, true),
    ).toBe(false);
  });
});
