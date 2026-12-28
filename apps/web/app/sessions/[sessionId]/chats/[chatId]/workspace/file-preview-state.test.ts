import { describe, expect, test } from "bun:test";
import { posix } from "node:path";
import { FetchError } from "@/lib/swr";
import {
  filePreviewFailureText,
  normalizePreviewPath,
  resolveFilePreview,
} from "./file-preview-state";

const a = { path: "src/a.md", content: "first", size: 5 };
const b = { path: "src/b.md", content: "second", size: 6 };
describe("file preview identity and availability", () => {
  test("keeps expected file errors actionable without leaking provider details", () => {
    expect(
      filePreviewFailureText(new FetchError("provider raw secret", 503)),
    ).toBe("Could not load this file.");
    expect(filePreviewFailureText(new FetchError("", 413))).toBe(
      "This file is too large to preview.",
    );
    expect(filePreviewFailureText(new FetchError("", 404))).toBe(
      "This file could not be found.",
    );
  });
  test("rejects previous data during loading and after mismatch/empty error", () => {
    expect(resolveFilePreview(b.path, a, undefined, true)).toEqual({
      status: "loading",
      data: null,
    });
    expect(resolveFilePreview(b.path, a, undefined, false)).toEqual({
      status: "unavailable",
      data: null,
    });
    expect(
      resolveFilePreview(b.path, b, new FetchError("", 503), false),
    ).toEqual({ status: "unavailable", data: null });
    expect(resolveFilePreview(b.path, b, undefined, false)).toEqual({
      status: "ready",
      data: b,
    });
  });
  test("rejects missing or malformed payload, preserves empty and binary file shapes", () => {
    for (const data of [
      undefined,
      { ...b, content: null },
      { ...b, size: NaN },
      { ...b, kind: "invalid" },
      { ...b, contentBase64: 12 },
    ]) {
      expect(
        resolveFilePreview(b.path, data as typeof b, undefined, false).data,
      ).toBeNull();
    }
    const empty = { ...b, content: "", size: 0 };
    const binary = { ...empty, kind: "binary" as const, contentBase64: "AA==" };
    expect(resolveFilePreview(b.path, empty, undefined, false).data).toEqual(
      empty,
    );
    expect(resolveFilePreview(b.path, binary, undefined, false).data).toEqual(
      binary,
    );
  });
  test("matches the server POSIX normalization for supported relative file paths", () => {
    for (const path of [
      "src/b.md",
      "./src/b.md",
      "src//b.md",
      "src/./b.md",
      "src/other/../b.md",
      "src\\b.md",
      " src/b.md ",
    ]) {
      const canonical = posix.normalize(path.trim().replaceAll("\\", "/"));
      expect(normalizePreviewPath(path)).toBe(canonical);
      expect(resolveFilePreview(path, b, undefined, false).status).toBe(
        "ready",
      );
    }
    for (const path of [
      "",
      " ",
      "../src/b.md",
      "/src/b.md",
      "a/../../b.md",
      ".",
      "\0bad",
    ]) {
      expect(normalizePreviewPath(path)).toBeNull();
    }
  });
});
