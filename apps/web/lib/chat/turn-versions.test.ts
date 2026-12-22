import { describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import {
  buildMessageVersionMap,
  extractChangedFilesFromParts,
  extractTurnVersions,
  filterDiffFilesForVersion,
  normalizeVersionFilePath,
} from "./turn-versions";

function msg(
  id: string,
  role: "user" | "assistant",
  parts: unknown[],
): Pick<UIMessage, "id" | "role" | "parts"> {
  return { id, role, parts: parts as UIMessage["parts"] };
}

describe("turn-versions (shared file summary & workspace versioning)", () => {
  test("assigns strictly sequential v1, v2, v3 ONLY to turns that actually changed files", () => {
    const messages = [
      msg("u1", "user", [{ type: "text", text: "Explain the architecture" }]),
      msg("a1", "assistant", [
        {
          type: "tool-read",
          state: "output-available",
          input: { filePath: "src/index.ts" },
        },
        { type: "text", text: "Here is how it works." },
      ]),
      msg("u2", "user", [{ type: "text", text: "Search for login" }]),
      msg("a2", "assistant", [
        {
          type: "tool-grep",
          state: "output-available",
          input: { pattern: "login" },
        },
        { type: "text", text: "Found in auth.ts" },
      ]),
      msg("u3", "user", [{ type: "text", text: "Add helper file" }]),
      msg("a3", "assistant", [
        {
          type: "tool-write",
          state: "output-available",
          input: {
            filePath: "/vercel/sandbox/src/helper.ts",
            content: "export const x = 1;",
          },
        },
      ]),
      msg("u4", "user", [{ type: "text", text: "Run tests" }]),
      msg("a4", "assistant", [
        {
          type: "tool-bash",
          state: "output-available",
          input: { command: "bun test" },
        },
        { type: "text", text: "All tests pass." },
      ]),
      msg("u5", "user", [{ type: "text", text: "Update index and helper" }]),
      msg("a5", "assistant", [
        {
          type: "tool-edit",
          state: "output-available",
          input: { filePath: "src/index.ts", oldString: "a", newString: "b" },
        },
        {
          type: "tool-edit",
          state: "output-available",
          input: {
            filePath: "./src/helper.ts",
            oldString: "1",
            newString: "2",
          },
        },
      ]),
    ];

    const versions = extractTurnVersions(messages);
    expect(
      versions.map((v) => ({
        v: v.versionNumber,
        id: v.messageId,
        files: v.fileList,
      })),
    ).toEqual([
      { v: 1, id: "a3", files: ["src/helper.ts"] },
      { v: 2, id: "a5", files: ["src/index.ts", "src/helper.ts"] },
    ]);

    const map = buildMessageVersionMap(messages);
    expect(map.get("a1")).toBeUndefined();
    expect(map.get("a2")).toBeUndefined();
    expect(map.get("a3")).toBe(1);
    expect(map.get("a4")).toBeUndefined();
    expect(map.get("a5")).toBe(2);
  });

  test("excludes failed (output-error), denied (output-denied), and streaming-input file edits from versions", () => {
    const messages = [
      msg("u1", "user", [{ type: "text", text: "Edit file" }]),
      msg("a1", "assistant", [
        {
          type: "tool-edit",
          state: "output-error",
          input: { filePath: "src/broken.ts" },
        },
        {
          type: "tool-write",
          state: "output-denied",
          input: { filePath: "src/denied.ts" },
        },
        {
          type: "tool-write",
          state: "input-streaming",
          input: { filePath: "src/partial.ts" },
        },
      ]),
      msg("u2", "user", [{ type: "text", text: "Try again" }]),
      msg("a2", "assistant", [
        {
          type: "tool-edit",
          state: "output-error",
          input: { filePath: "src/first-try-failed.ts" },
        },
        {
          type: "tool-edit",
          state: "output-available",
          input: { filePath: "src/succeeded.ts" },
        },
      ]),
    ];

    const versions = extractTurnVersions(messages);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.versionNumber).toBe(1);
    expect(versions[0]?.messageId).toBe("a2");
    expect(versions[0]?.fileList).toEqual(["src/succeeded.ts"]);
  });

  test("handles apply_patch multi-file patches and alternate file_path / path keys", () => {
    const files = extractChangedFilesFromParts([
      {
        type: "tool-write_file",
        state: "output-available",
        input: { file_path: "/vercel/sandbox/a.ts" },
      },
      {
        type: "tool-delete_file",
        state: "output-available",
        input: { path: "./old.ts" },
      },
      {
        type: "tool-apply_patch",
        state: "output-available",
        input: {
          patch: [
            "*** Begin Patch",
            "*** Update File: src/foo.ts",
            "*** Add File: src/bar.ts",
            "*** Delete File: src/baz.ts",
            "*** End Patch",
          ].join("\n"),
        },
      },
    ]);

    expect(Array.from(files).sort()).toEqual([
      "a.ts",
      "old.ts",
      "src/bar.ts",
      "src/baz.ts",
      "src/foo.ts",
    ]);
  });

  test("filterDiffFilesForVersion returns exact version subset and NEVER falls back to all files when empty", () => {
    const messages = [
      msg("u1", "user", [{ type: "text", text: "v1" }]),
      msg("a1", "assistant", [
        {
          type: "tool-write",
          state: "output-available",
          input: { filePath: "src/committed-already.ts" },
        },
      ]),
      msg("u2", "user", [{ type: "text", text: "v2" }]),
      msg("a2", "assistant", [
        {
          type: "tool-edit",
          state: "output-available",
          input: { filePath: "src/still-dirty.ts" },
        },
      ]),
    ];

    const versions = extractTurnVersions(messages);
    const diffFiles = [
      { path: "src/still-dirty.ts", diff: "+line" },
      { path: "src/unrelated.ts", diff: "+other" },
    ];

    // All changes -> returns all
    expect(filterDiffFilesForVersion(diffFiles, null)).toHaveLength(2);
    // Version 2 -> returns ONLY src/still-dirty.ts
    expect(filterDiffFilesForVersion(diffFiles, versions[1]!)).toEqual([
      { path: "src/still-dirty.ts", diff: "+line" },
    ]);
    // Version 1 -> its file was already committed; MUST return [] (not all 2 files!)
    expect(filterDiffFilesForVersion(diffFiles, versions[0]!)).toEqual([]);
  });

  test("state-less, preliminary and pending tool parts never create versions", async () => {
    const { isAppliedFileChangePart } = await import("./turn-versions");
    const base = { type: "tool-write", toolName: "write", output: {} };
    expect(
      isAppliedFileChangePart({ ...base, state: "output-available" }),
    ).toBe(true);
    expect(isAppliedFileChangePart(base)).toBe(false);
    expect(
      isAppliedFileChangePart({
        ...base,
        state: "output-available",
        preliminary: true,
      }),
    ).toBe(false);
    expect(
      isAppliedFileChangePart({ ...base, state: "approval-requested" }),
    ).toBe(false);
    expect(isAppliedFileChangePart({ ...base, state: "input-available" })).toBe(
      false,
    );
    expect(
      isAppliedFileChangePart({
        ...base,
        state: "output-available",
        output: { success: false },
      }),
    ).toBe(false);
  });

  test("normalizeVersionFilePath strips sandbox cwd, leading ./ and /", () => {
    expect(normalizeVersionFilePath("/vercel/sandbox/src/app.ts")).toBe(
      "src/app.ts",
    );
    expect(normalizeVersionFilePath("./src/app.ts")).toBe("src/app.ts");
    expect(normalizeVersionFilePath("/src/app.ts")).toBe("/src/app.ts");
  });

  test("counts only completed, non-failed file edits as versions", () => {
    const messages = [
      msg("m-ok", "assistant", [
        {
          type: "tool-write",
          state: "output-available",
          input: { filePath: "src/ok.ts" },
          output: { success: true },
        },
      ]),
      msg("m-structured-fail", "assistant", [
        {
          type: "tool-edit",
          state: "output-available",
          input: { filePath: "src/failed.ts" },
          output: { success: false, error: "oldString not found" },
        },
      ]),
      msg("m-executing", "assistant", [
        {
          type: "tool-write",
          state: "input-available",
          input: { filePath: "src/executing.ts" },
        },
      ]),
    ];
    const versions = extractTurnVersions(messages);
    // Only the successful write counts, so the later turns are never
    // renumbered by a failed or in-flight edit.
    expect(versions).toHaveLength(1);
    expect(versions[0]?.messageId).toBe("m-ok");
    expect(versions[0]?.fileList).toEqual(["src/ok.ts"]);
  });

  test("associates apply_patch move destinations with the version", () => {
    const messages = [
      msg("m-move", "assistant", [
        {
          type: "tool-apply_patch",
          state: "output-available",
          input: {
            patch:
              "*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n@@\n-a\n+b\n*** End Patch",
          },
        },
      ]),
    ];
    expect(extractTurnVersions(messages)[0]?.fileList.sort()).toEqual([
      "src/new.ts",
      "src/old.ts",
    ]);
  });

  test("excludes approval-requested and approval-responded tool states until executed", () => {
    const messages = [
      msg("m-pending", "assistant", [
        {
          type: "tool-write_file",
          state: "approval-requested",
          input: { filePath: "src/pending.ts" },
        },
        {
          type: "tool-edit_file",
          state: "approval-responded",
          input: { filePath: "src/pending2.ts" },
        },
      ]),
    ];
    expect(extractTurnVersions(messages)).toEqual([]);
  });

  test("preserves leading slash on absolute paths outside sandbox cwd to avoid repo-relative collisions", () => {
    expect(normalizeVersionFilePath("/vercel/sandbox/src/app.ts")).toBe(
      "src/app.ts",
    );
    expect(normalizeVersionFilePath("./src/app.ts")).toBe("src/app.ts");
    expect(normalizeVersionFilePath("/etc/hosts")).toBe("/etc/hosts");
  });
});
