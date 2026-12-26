import { describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelMessage } from "ai";
import { createReadFileState, rebuildReadFileState } from "./read-state";

mock.module("@entry-agents/sandbox", () => ({
  connectSandbox: async (state: {
    sandboxId?: string;
    workingDirectory?: string;
  }) => {
    const workingDirectory = state.workingDirectory ?? "/repo";
    return {
      workingDirectory,
      stat: (p: string) => stat(p),
      readFile: (p: string, e: BufferEncoding) => readFile(p, { encoding: e }),
      readFileBuffer: (p: string) => readFile(p),
      writeFile: (p: string, c: string, e: BufferEncoding) =>
        writeFile(p, c, { encoding: e }),
      mkdir: (d: string, o?: { recursive?: boolean }) => mkdir(d, o),
    };
  },
}));

const { readFileTool } = await import("./read");
const { editFileTool, writeFileTool } = await import("./write");

function executionOptions(experimental_context: unknown) {
  return { toolCallId: "tool-call-1", messages: [], experimental_context };
}

/**
 * Builds the shape the AI SDK hands prepareStep on a later step: a
 * ModelMessage whose tool content carries the raw tool output object.
 * Cast once, here, instead of sprinkling `as` through every test.
 */
function toolResultMessage(toolName: string, output: unknown): ModelMessage {
  return {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "call-1", toolName, output }],
  } as unknown as ModelMessage;
}

function contextFor(workingDirectory: string) {
  return {
    sandbox: {
      state: { type: "vercel" as const, sandboxId: "x", workingDirectory },
      workingDirectory,
    },
    model: "test-model",
    readFileState: createReadFileState(),
  };
}

describe("read gate lifecycle", () => {
  test("in-step: read then edit succeeds", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(path.join(dir, "a.txt"), "one\ntwo\nthree", "utf-8");
    const context = contextFor(dir);
    await readFileTool().execute?.(
      { filePath: "a.txt" },
      executionOptions(context),
    );
    const edit = await editFileTool().execute?.(
      { filePath: "a.txt", oldString: "two", newString: "TWO" },
      executionOptions(context),
    );
    expect(edit).toMatchObject({ success: true });
  });

  test("cross-step: rebuild from the read tool-result restores the gate", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(path.join(dir, "b.txt"), "alpha\nbeta\nomega", "utf-8");
    const read = await readFileTool().execute?.(
      { filePath: "b.txt" },
      executionOptions(contextFor(dir)),
    );
    const rebuilt = rebuildReadFileState(
      [toolResultMessage("read", read)],
      createReadFileState(),
    );
    const edit = await editFileTool().execute?.(
      { filePath: "b.txt", oldString: "beta", newString: "BETA" },
      executionOptions({ ...contextFor(dir), readFileState: rebuilt }),
    );
    expect(edit).toMatchObject({ success: true });
  });

  test("write then edit requires an intervening read", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    const context = contextFor(dir);
    await writeFileTool().execute?.(
      { filePath: "fresh.txt", content: "hello\nworld" },
      executionOptions(context),
    );
    const edit = await editFileTool().execute?.(
      { filePath: "fresh.txt", oldString: "hello", newString: "HELLO" },
      executionOptions(context),
    );
    expect(edit).toMatchObject({ success: false, gate: "unread" });
  });

  test("REGRESSION: re-reading a DIFFERENT range returns those lines, not the notice", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(
      path.join(dir, "d.txt"),
      "one\ntwo\nthree\nfour\nfive",
      "utf-8",
    );
    const context = contextFor(dir);

    await readFileTool().execute?.(
      { filePath: "d.txt" },
      executionOptions(context),
    );
    const ranged = await readFileTool().execute?.(
      { filePath: "d.txt", offset: 4, limit: 2 },
      executionOptions(context),
    );

    expect(ranged).toMatchObject({ success: true });
    expect((ranged as { unchanged?: boolean }).unchanged).toBeUndefined();
    expect((ranged as { content: string }).content).toContain("4: four");
    expect((ranged as { content: string }).content).toContain("5: five");
    expect((ranged as { content: string }).content).not.toContain("1: one");
  });

  test("re-reading the SAME range still short-circuits to the notice", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(path.join(dir, "e.txt"), "one\ntwo\nthree", "utf-8");
    const context = contextFor(dir);

    await readFileTool().execute?.(
      { filePath: "e.txt" },
      executionOptions(context),
    );
    const again = await readFileTool().execute?.(
      { filePath: "e.txt" },
      executionOptions(context),
    );

    expect(again).toMatchObject({ success: true, unchanged: true });
    const third = await readFileTool().execute?.(
      { filePath: "e.txt" },
      executionOptions(context),
    );
    expect((third as { unchanged?: boolean }).unchanged).toBeUndefined();
    expect((third as { content: string }).content).toContain("2: two");
  });

  test("another context with the same file/path/hash cannot inherit a previous read", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(path.join(dir, "shared.txt"), "visible evidence", "utf-8");
    await readFileTool().execute?.(
      { filePath: "shared.txt" },
      executionOptions(contextFor(dir)),
    );
    const fresh = await readFileTool().execute?.(
      { filePath: "shared.txt" },
      executionOptions(contextFor(dir)),
    );
    expect((fresh as { unchanged?: boolean }).unchanged).toBeUndefined();
    expect(fresh).toMatchObject({ success: true, startLine: 1, endLine: 1 });
    expect((fresh as { content: string }).content).toContain(
      "visible evidence",
    );
  });

  test("force returns actual content and no unchanged notice", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(path.join(dir, "force.txt"), "actual evidence", "utf-8");
    const context = contextFor(dir);
    await readFileTool().execute?.(
      { filePath: "force.txt" },
      executionOptions(context),
    );
    const forced = await readFileTool().execute?.(
      { filePath: "force.txt", freshness: "force" },
      executionOptions(context),
    );
    expect((forced as { unchanged?: boolean }).unchanged).toBeUndefined();
    expect((forced as { content: string }).content).toContain(
      "actual evidence",
    );
  });

  test("past-EOF response cannot unlock an unread file in live or rebuilt gate state", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(path.join(dir, "eof.txt"), "real content", "utf-8");
    const context = contextFor(dir);
    const result = await readFileTool().execute?.(
      { filePath: "eof.txt", offset: 500 },
      executionOptions(context),
    );
    expect(result).toMatchObject({ success: true, readEvidence: false });
    expect(context.readFileState.size).toBe(0);
    const rebuilt = rebuildReadFileState([toolResultMessage("read", result)]);
    expect(rebuilt.size).toBe(0);
  });

  test("a dedup notice left after compaction is not independent read evidence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    await writeFile(path.join(dir, "notice.txt"), "original file", "utf-8");
    const context = contextFor(dir);
    const first = await readFileTool().execute?.(
      { filePath: "notice.txt" },
      executionOptions(context),
    );
    const notice = await readFileTool().execute?.(
      { filePath: "notice.txt" },
      executionOptions(context),
    );
    expect(notice).toMatchObject({ unchanged: true });
    expect(rebuildReadFileState([toolResultMessage("read", notice)]).size).toBe(
      0,
    );
    expect(
      rebuildReadFileState([
        toolResultMessage("read", first),
        toolResultMessage("read", notice),
      ]).has("notice.txt"),
    ).toBe(true);
  });

  test("image force returns pixels again and oversized image failure never becomes an unchanged success", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gate-"));
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mP8/x8AAusB9Y9k2WQAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(path.join(dir, "preview.png"), png);
    await writeFile(path.join(dir, "oversize.png"), Buffer.alloc(128_000));
    const context = contextFor(dir);
    const first = await readFileTool().execute?.(
      { filePath: "preview.png" },
      executionOptions(context),
    );
    expect(first).toMatchObject({
      success: true,
      image: { data: png.toString("base64") },
    });
    const forced = await readFileTool().execute?.(
      { filePath: "preview.png", freshness: "force" },
      executionOptions(context),
    );
    expect(forced).toMatchObject({
      success: true,
      image: { data: png.toString("base64") },
    });
    for (let i = 0; i < 2; i++) {
      const large = await readFileTool().execute?.(
        { filePath: "oversize.png" },
        executionOptions(context),
      );
      expect(large).toMatchObject({ success: false });
    }
  });
});
