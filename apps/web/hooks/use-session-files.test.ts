import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSessionFilesResponse } from "./use-session-files";

describe("file listing response", () => {
  test("preserves confirmed empty and valid entries instead of confusing absence with empty", () => {
    expect(parseSessionFilesResponse({ files: [] })).toEqual({ files: [] });
    const files = [
      { value: "src/", display: "src/", isDirectory: true },
      {
        value: "src/example.ts",
        display: "src/example.ts",
        isDirectory: false,
      },
    ];
    expect(parseSessionFilesResponse({ files })).toEqual({ files });
  });
  test("invalid successful GET payload cannot enter the SWR file-list cache", () => {
    expect(() =>
      parseSessionFilesResponse({
        files: Array.from({ length: 5001 }, () => ({
          value: "x",
          display: "x",
          isDirectory: false,
        })),
      }),
    ).toThrow("Could not load files.");
    for (const value of [
      undefined,
      null,
      {},
      { files: null },
      { files: {} },
      { files: [null] },
      { files: [{ value: 1, display: "file", isDirectory: false }] },
      { files: [{ value: "", display: "", isDirectory: false }] },
      { files: [{ value: "x", display: "x", isDirectory: "false" }] },
    ]) {
      expect(() => parseSessionFilesResponse(value)).toThrow(
        "Could not load files.",
      );
    }
  });
});

// The chat context already exposes the error; keep it connected to the rail.
test("workspace files receive the actual list error, not an empty substitute", () => {
  const content = readFileSync(
    new URL(
      "../app/sessions/[sessionId]/chats/[chatId]/session-chat-content.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  const panel = readFileSync(
    new URL(
      "../app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-panel.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  const filesTab = readFileSync(
    new URL(
      "../app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-files-tab.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  expect(content).toContain("filesError={filesError}");
  expect(panel).toContain("filesError={filesError}");
  expect(filesTab).toContain("filesError={filesError}");
  expect(filesTab).not.toContain("files={files ?? []}");
});
