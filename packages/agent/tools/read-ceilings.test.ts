import { describe, expect, test } from "bun:test";

import {
  READ_BYTE_CEILING,
  READ_MAX_LINE_CHARS,
  applyByteCeiling,
  clampLine,
  checkUnchangedRead,
  hashFileContent,
  isDevicePath,
  isLikelyBinary,
  normalizeFileContent,
  recordRead,
  getReadDedupStore,
  selectLines,
} from "./read-ceilings";

describe("read ceilings (Command Code read-tool model)", () => {
  test("normalizeFileContent strips BOM and normalizes CRLF", () => {
    expect(normalizeFileContent("\uFEFFa\r\nb\r\n")).toBe("a\nb\n");
    expect(normalizeFileContent("a\nb")).toBe("a\nb");
  });

  test("isLikelyBinary detects NUL bytes in the head", () => {
    expect(isLikelyBinary("plain text\nwith lines")).toBe(false);
    expect(isLikelyBinary(`text\x00more`.repeat(1))).toBe(true);
    expect(isLikelyBinary(`${"x".repeat(9000)}\x00buried-past-8k`)).toBe(false);
  });

  test("isDevicePath refuses /dev and /proc/N/fd before any I/O", () => {
    for (const p of [
      "/dev/zero",
      "/dev/stdin",
      "/dev/random",
      "/dev/sda1",
      "/proc/42/fd/3",
    ]) {
      expect(isDevicePath(p)).toBe(true);
    }
    for (const p of [
      "/home/user/dev/zero.txt",
      "/repo/proc-file.ts",
      "src/dev.ts",
    ]) {
      expect(isDevicePath(p)).toBe(false);
    }
  });

  test("clampLine clamps hostile single lines with a visible marker", () => {
    const long = "a".repeat(READ_MAX_LINE_CHARS + 500);
    const { line, clampedChars } = clampLine(long);
    expect(clampedChars).toBe(500);
    expect(line).toContain("[line clamped: 500 more chars]");
    expect(clampLine("short").clampedChars).toBe(0);
  });

  test("selectLines: positive offset reads forward within the window", () => {
    const lines = ["l1", "l2", "l3", "l4", "l5"];
    const sel = selectLines(lines, { offset: 2, limit: 2 });
    expect(sel.lines).toEqual(["l2", "l3"]);
    expect(sel.startLine).toBe(2);
    expect(sel.endLine).toBe(3);
    expect(sel.truncated).toBe(true);
  });

  test("selectLines: negative offset reads the tail", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `l${i + 1}`);
    const sel = selectLines(lines, { offset: -50 });
    expect(sel.lines.length).toBe(50);
    expect(sel.lines[0]).toBe("l51");
    expect(sel.lines[49]).toBe("l100");
    expect(sel.truncated).toBe(false);
  });

  test("selectLines: offset -50 with limit 10 reads the last 10", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `l${i + 1}`);
    const sel = selectLines(lines, { offset: -50, limit: 10 });
    expect(sel.lines.length).toBe(10);
    expect(sel.lines[0]).toBe("l51");
  });

  test("selectLines: full file within window is not truncated", () => {
    const sel = selectLines(["a", "b"]);
    expect(sel.truncated).toBe(false);
    expect(sel.startLine).toBe(1);
    expect(sel.endLine).toBe(2);
  });

  test("applyByteCeiling cuts wide content and precomputes the resume offset", () => {
    const lines = ["x".repeat(10_000), "y".repeat(10_000), "z".repeat(10_000)];
    const sel = selectLines(lines, {});
    expect(sel.truncated).toBe(false);

    const capped = applyByteCeiling(sel);
    expect(capped.lines.length).toBe(2); // 2 x 10KB fits 25KiB including numbering; third does not
    expect(capped.truncated).toBe(true);
    expect(capped.nextOffset).toBe(3);
    expect(
      Buffer.byteLength(
        capped.lines
          .map((line, i) => `${capped.startLine + i}: ${line}\n`)
          .join(""),
        "utf8",
      ),
    ).toBeLessThanOrEqual(READ_BYTE_CEILING);
  });

  test("UTF-8 bytes and line numbering, not UTF-16 string length, decide paging", () => {
    const lines = Array.from({ length: 8 }, () => "💡".repeat(1000));
    const capped = applyByteCeiling(selectLines(lines, { offset: 2 }));
    expect(capped.lines.length).toBe(6);
    expect(capped.startLine).toBe(2);
    expect(capped.nextOffset).toBe(8);
    expect(
      Buffer.byteLength(
        capped.lines
          .map((line, i) => `${capped.startLine + i}: ${line}\n`)
          .join(""),
        "utf8",
      ),
    ).toBeLessThanOrEqual(READ_BYTE_CEILING);
    const next = applyByteCeiling(
      selectLines(lines, { offset: capped.nextOffset! }),
    );
    expect(next.startLine).toBe(8);
    expect(next.lines).toEqual([lines[7]!]);
  });

  test("oversized first line makes progress with explicit byte clamp", () => {
    const selection = selectLines(["💡".repeat(50_000), "next"]);
    const result = applyByteCeiling(selection);
    expect(result.lines.length).toBe(1);
    expect(result.lines[0]).toContain("line clamped by byte ceiling");
    expect(result.nextOffset).toBe(2);
    expect(result.truncated).toBe(true);
    expect(
      Buffer.byteLength(`1: ${result.lines[0]}\n`, "utf8"),
    ).toBeLessThanOrEqual(READ_BYTE_CEILING);
    const last = applyByteCeiling(selectLines(["x".repeat(50_000)]));
    expect(last.lines.length).toBe(1);
    expect(last.truncated).toBe(true);
    expect(last.nextOffset).toBeNull();
  });

  test("fractional offsets and excessive limits cannot emit invalid line numbers", () => {
    const sel = selectLines(
      Array.from({ length: 3000 }, (_, i) => `l${i + 1}`),
      { offset: 2.9, limit: 3000 },
    );
    expect(sel.startLine).toBe(2);
    expect(sel.lines.length).toBe(2000);
    expect(sel.endLine).toBe(2001);
  });

  test("applyByteCeiling returns nextOffset null when nothing was cut", () => {
    const sel = selectLines(["a", "b", "c"]);
    expect(applyByteCeiling(sel).nextOffset).toBeNull();
  });

  test("unchanged-read dedup consumes itself on hit", () => {
    const store = getReadDedupStore({});
    const key = "wd:/repo/src/a.ts";
    const hash = hashFileContent("stable content");

    expect(checkUnchangedRead(store, key, hash)).toBe(false); // first read: no
    recordRead(store, key, hash);

    expect(checkUnchangedRead(store, key, hash)).toBe(true); // re-read: unchanged
    expect(checkUnchangedRead(store, key, hash)).toBe(false); // consumed: full again
  });

  test("dedup misses when content changed", () => {
    const store = getReadDedupStore({});
    const key = "wd:/repo/b.ts";
    recordRead(store, key, hashFileContent("v1"));
    expect(checkUnchangedRead(store, key, hashFileContent("v2"))).toBe(false);
  });

  test("dedup never carries file evidence to another context", () => {
    const contextA = {};
    const contextB = {};
    const a = getReadDedupStore(contextA);
    const b = getReadDedupStore(contextB);
    const hash = hashFileContent("same");
    recordRead(a, "same:/workspace/a.ts:1:500", hash);
    expect(checkUnchangedRead(b, "same:/workspace/a.ts:1:500", hash)).toBe(
      false,
    );
    expect(
      checkUnchangedRead(
        getReadDedupStore(contextA),
        "same:/workspace/a.ts:1:500",
        hash,
      ),
    ).toBe(true);
    expect(getReadDedupStore(undefined)).toBeUndefined();
  });

  test("dedup keys are per-path", () => {
    const store = getReadDedupStore({});
    const hash = hashFileContent("same");
    recordRead(store, "wd:/repo/c.ts", hash);
    expect(checkUnchangedRead(store, "wd:/repo/d.ts", hash)).toBe(false);
  });
});
