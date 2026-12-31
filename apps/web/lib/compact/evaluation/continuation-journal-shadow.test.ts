import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { convertToModelMessages, modelMessageSchema, type UIMessage } from "ai";
import { withoutUndefined } from "../../../app/workflows/serialization";
import {
  makeContinuationModelProjection,
  restoreContinuationModelProjection,
  MAX_HANDOFF_PROJECTION_BYTES,
} from "../model-projection";
import { compileContextCandidate } from "./context-generation";
import {
  captureShadowContinuation,
  readShadowContinuation,
  MAX_SHADOW_UI_ROWS,
  MAX_SHADOW_UI_PARTS,
  MAX_SHADOW_MODEL_EVENTS,
} from "./continuation-journal-shadow";
const scope = {
  tenantId: "fixture-owner",
  chatId: "fixture-chat",
  protocol: "openai.chat",
  prefixConfig: "fixture-prepared-system-and-tool-config",
  generation: 1,
};
const row = (
  id: string,
  role: "user" | "assistant",
  text: string,
): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
const fixture = (): UIMessage[] => [
  row("goal", "user", "Never repeat completed tool work."),
  ...Array.from({ length: 8 }, (_, i) =>
    row("old-" + i, "assistant", "Recorded exploration. ".repeat(300)),
  ),
  row("request", "user", "Read the fixture files."),
  {
    id: "tool",
    role: "assistant",
    parts: [
      { type: "step-start" },
      {
        type: "dynamic-tool",
        toolName: "read",
        toolCallId: "call1",
        state: "output-available",
        input: { path: "example.txt" },
        output: { text: "Done" },
      },
      {
        type: "dynamic-tool",
        toolName: "read",
        toolCallId: "call2",
        state: "output-error",
        input: { path: "missing.txt" },
        errorText: "Not found",
      },
    ],
  },
  row("end", "assistant", "Finished."),
];
async function initial(history = fixture(), generation = 1) {
  const captured = await captureShadowContinuation({
    ...scope,
    history,
    generation,
  });
  if (!captured) throw new Error("Expected complete synthetic journal");
  const opts = {
    authority: captured.authority,
    history,
    prefixConfig: scope.prefixConfig,
    targetProtocol: scope.protocol,
    completedThrough: captured.events.length,
    recentMessages: 2,
    maxProjectionBytes: MAX_HANDOFF_PROJECTION_BYTES,
  };
  const compile = compileContextCandidate({
    events: captured.events,
    current: captured.authority.source,
    prefixConfig: scope.prefixConfig,
    targetProtocol: scope.protocol,
    completedThrough: opts.completedThrough,
    recentMessages: opts.recentMessages,
    maxProjectionBytes: opts.maxProjectionBytes,
  });
  return { captured, opts, compile };
}
describe("offline SDK-backed continuation journal seam", () => {
  test("whole pinned SDK conversion matches source-linked tool blocks and exact replay", async () => {
    const { captured, opts, compile } = await initial();
    expect(compile.ok).toBe(true);
    if (!compile.ok) throw new Error(compile.reason);
    const full = withoutUndefined(await convertToModelMessages(opts.history));
    expect(
      captured.events.map((e) => e.kind === "message" && e.message),
    ).toEqual(full);
    const toolEvents = captured.events.filter(
      (e) => e.sourceUiMessageId === "tool",
    );
    expect(
      toolEvents.map((e) => e.kind === "message" && e.message.role),
    ).toEqual(["assistant", "tool"]);
    const accepted = await readShadowContinuation({
      ...opts,
      // oxlint-disable-next-line unicorn/prefer-structured-clone -- simulate persisted JSON receipt
      offered: JSON.parse(JSON.stringify(compile.candidate)),
    });
    expect(accepted).toEqual({
      kind: "candidate",
      projectionJson: compile.candidate.projectionJson,
      checksum: compile.candidate.projectionChecksum,
    });
    const replay = await readShadowContinuation({
      ...opts,
      offered: { ...compile.candidate, projectionJson: "{}" },
    });
    expect(replay.kind).toBe("exact-replay");
    if (replay.kind !== "exact-replay") throw new Error("Missing replay");
    const tail = JSON.parse(replay.projectionJson).exactTail;
    expect(tail).toEqual(full);
    expect(
      tail.every(
        (message: unknown) => modelMessageSchema.safeParse(message).success,
      ),
    ).toBe(true);
    expect(
      createHash("sha256").update(replay.projectionJson).digest("hex"),
    ).toBe(replay.checksum);
  });
  test("legacy handoff manifest alone cannot certify offered model bytes", async () => {
    const { opts, compile } = await initial();
    if (!compile.ok) throw new Error(compile.reason);
    const full = withoutUndefined(await convertToModelMessages(opts.history));
    const assistant = opts.history.at(-1)!;
    // v2 intentionally validates UI history identity, not the offered model bytes.
    const history = opts.history.map(({ id, role, parts }) => ({
      id,
      role,
      parts,
    }));
    const legacy = makeContinuationModelProjection({
      modelMessages: full,
      history,
      assistant: {
        id: assistant.id,
        role: assistant.role,
        parts: assistant.parts,
      },
      contextFingerprint: "a".repeat(64),
    });
    if (!legacy) throw new Error("Expected fixture legacy handoff");
    const changed = [{ role: "user" as const, content: "Changed payload" }];
    expect(
      restoreContinuationModelProjection({
        projection: { ...legacy, modelMessages: changed },
        history,
        assistantId: assistant.id,
      }),
    ).toEqual(changed);
    const shadow = await readShadowContinuation({
      ...opts,
      offered: {
        ...compile.candidate,
        projectionJson: JSON.stringify(changed),
      },
    });
    expect(shadow.kind).toBe("exact-replay");
    if (shadow.kind !== "exact-replay") throw new Error("Missing replay");
    expect(JSON.parse(shadow.projectionJson).exactTail).toEqual(full);
    const foreign = {
      ...opts.authority,
      source: { ...opts.authority.source, tenantId: "different-owner" },
    };
    expect(
      await readShadowContinuation({
        ...opts,
        authority: foreign,
        offered: compile.candidate,
      }),
    ).toEqual({ kind: "blocked", reason: "stale-source" });
  });

  test("new correction, same-ID edits and generation races cannot reuse stale authority", async () => {
    const { opts, compile } = await initial();
    if (!compile.ok) throw new Error(compile.reason);
    const appended = [
      ...opts.history,
      row("correction", "user", "Don't edit files."),
    ];
    expect(
      await readShadowContinuation({
        ...opts,
        history: appended,
        offered: compile.candidate,
      }),
    ).toEqual({ kind: "blocked", reason: "stale-source" });
    const edited = opts.history.map((r) =>
      r.id === "goal" ? row(r.id, "user", "Edited instruction") : r,
    );
    expect(
      await readShadowContinuation({
        ...opts,
        history: edited,
        offered: compile.candidate,
      }),
    ).toEqual({ kind: "blocked", reason: "stale-source" });
    const fresh = await initial(appended, 2);
    const recovered = await readShadowContinuation({
      ...fresh.opts,
      offered: compile.candidate,
    });
    expect(recovered.kind).toBe("exact-replay");
    if (recovered.kind !== "exact-replay") throw new Error("Missing replay");
    expect(JSON.parse(recovered.projectionJson).exactTail.at(-1)).toEqual({
      role: "user",
      content: [{ type: "text", text: "Don't edit files." }],
    });
    expect(
      await readShadowContinuation({ ...opts, prefixConfig: "changed" }),
    ).toEqual({ kind: "blocked", reason: "prefix-changed" });
  });
  test("pinned SDK cannot silently discard role-incompatible or provisional effects", async () => {
    const settled = {
      type: "dynamic-tool",
      toolName: "read",
      toolCallId: "tool",
      state: "output-available",
      input: { path: "x" },
      output: "done",
    } as const;
    const malformed: unknown[] = [
      {
        id: "user-tool",
        role: "user",
        parts: [{ type: "text", text: "User" }, settled],
      },
      {
        id: "system-tool",
        role: "system",
        parts: [{ type: "text", text: "System" }, settled],
      },
      {
        id: "user-reason",
        role: "user",
        parts: [{ type: "reasoning", text: "Unknown" }],
      },
      {
        id: "user-step",
        role: "user",
        parts: [{ type: "step-start" }, { type: "text", text: "User" }],
      },
      {
        id: "preliminary",
        role: "assistant",
        parts: [{ ...settled, preliminary: true }],
      },
      {
        id: "approval",
        role: "assistant",
        parts: [{ ...settled, approval: { id: "pending" } }],
      },
      {
        id: "denied",
        role: "assistant",
        parts: [{ ...settled, approval: { id: "denied", approved: false } }],
      },
      {
        id: "stream-text",
        role: "assistant",
        parts: [{ type: "text", text: "Partial", state: "streaming" }],
      },
      {
        id: "stream-reason",
        role: "assistant",
        parts: [{ type: "reasoning", text: "Partial", state: "streaming" }],
      },
      {
        id: "tail-start",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }, { type: "step-start" }],
      },
      {
        id: "double-start",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "step-start" },
          { type: "text", text: "Partial" },
        ],
      },
      { id: 1, role: "user", parts: [{ type: "text", text: "Invalid id" }] },
      {
        id: "bad-tool-id",
        role: "assistant",
        parts: [{ ...settled, toolCallId: "" }],
      },
      {
        id: "bad-tool-name",
        role: "assistant",
        parts: [{ ...settled, toolName: "" }],
      },
      {
        id: "missing-input",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "read",
            toolCallId: "x",
            state: "output-available",
            output: "ok",
          },
        ],
      },
      {
        id: "static-tool-ignored-name",
        role: "assistant",
        parts: [{ ...settled, type: "tool-read", toolName: "different" }],
      },
    ];
    for (const message of malformed)
      expect(
        await captureShadowContinuation({
          ...scope,
          history: [message as UIMessage],
        }),
      ).toBeUndefined();
  });

  test("immutable entry authority, history and capture generation races are rejected after SDK yields", async () => {
    const { opts, compile } = await initial();
    if (!compile.ok) throw new Error(compile.reason);
    const changed = structuredClone(opts);
    const pending = readShadowContinuation({
      ...changed,
      offered: compile.candidate,
    });
    changed.authority.source.generation++;
    expect(await pending).toEqual({ kind: "blocked", reason: "stale-source" });
    const corrected = structuredClone(opts);
    const pendingCorrection = readShadowContinuation({
      ...corrected,
      offered: compile.candidate,
    });
    corrected.history.push(row("new", "user", "Correction while processing"));
    expect(await pendingCorrection).toEqual({
      kind: "blocked",
      reason: "stale-source",
    });
    const captureInput = { ...scope, history: fixture() };
    const pendingCapture = captureShadowContinuation(captureInput);
    captureInput.generation++;
    expect(await pendingCapture).toBeUndefined();
  });

  test("UI row, part and converted-model caps refuse excessive work", async () => {
    expect(
      await captureShadowContinuation({
        ...scope,
        history: Array.from({ length: MAX_SHADOW_UI_ROWS + 1 }, (_, i) =>
          row("row-" + i, "user", "x"),
        ),
      }),
    ).toBeUndefined();
    expect(
      await captureShadowContinuation({
        ...scope,
        history: [
          {
            id: "parts",
            role: "user",
            parts: Array.from({ length: MAX_SHADOW_UI_PARTS + 1 }, () => ({
              type: "text",
              text: "x",
            })),
          },
        ],
      }),
    ).toBeUndefined();
    const expanded: UIMessage[] = Array.from(
      { length: MAX_SHADOW_UI_ROWS },
      (_, i) => ({
        id: `expanded-${i}`,
        role: "assistant",
        parts: Array.from({ length: i < 500 ? 6 : 5 }, (_, j) => ({
          type: "dynamic-tool" as const,
          toolName: "read",
          toolCallId: `call-${i}-${j}`,
          state: "output-available" as const,
          input: {},
          output: "ok",
        })).flatMap((part, j) =>
          j === 0 ? [part] : [{ type: "step-start" as const }, part],
        ),
      }),
    );
    expect(expanded.reduce((sum, row) => sum + row.parts.length, 0)).toBe(
      MAX_SHADOW_UI_PARTS,
    );
    expect((await convertToModelMessages(expanded)).length).toBeGreaterThan(
      MAX_SHADOW_MODEL_EVENTS,
    );
    expect(
      await captureShadowContinuation({ ...scope, history: expanded }),
    ).toBeUndefined();
  });

  test("incomplete effects, duplicate UI identity, unsupported attachments and budget fail closed", async () => {
    const { opts, compile } = await initial();
    if (!compile.ok) throw new Error(compile.reason);
    const malformed: UIMessage[] = [
      {
        id: "pending",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "read",
            toolCallId: "pending",
            state: "input-available",
            input: { path: "x" },
          },
        ],
      },
      {
        id: "file",
        role: "user",
        parts: [
          {
            type: "file",
            mediaType: "image/png",
            url: "https://example.invalid/image",
          },
        ],
      },
      row("goal", "user", "Duplicate identity"),
    ];
    for (const extra of malformed)
      expect(
        await captureShadowContinuation({
          ...scope,
          history: [...opts.history, extra],
        }),
      ).toBeUndefined();
    expect(
      await readShadowContinuation({
        ...opts,
        maxProjectionBytes: 8,
        offered: compile.candidate,
      }),
    ).toEqual({ kind: "blocked", reason: "over-budget" });
    expect(
      await readShadowContinuation({
        ...opts,
        targetProtocol: "other",
        offered: compile.candidate,
      }),
    ).toEqual({ kind: "blocked", reason: "provider-bound" });
    const large = await initial([
      row("large", "user", "x".repeat(MAX_HANDOFF_PROJECTION_BYTES + 1)),
    ]);
    expect(
      await readShadowContinuation({
        ...large.opts,
        maxProjectionBytes: 2 * MAX_HANDOFF_PROJECTION_BYTES,
      }),
    ).toEqual({ kind: "blocked", reason: "over-budget" });
  });
});
