import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { normalizeToolMessagePairs } from "@entry-agents/agent/tool-message-pairing";
import { buildFallbackCompactionSummary } from "../helpers";
import { restoreCheckpointHistory } from "../continuation";
import {
  compileContextCandidate,
  recoverContextProjection,
  sourceFence,
  validateActivation,
  type ContextCandidate,
  type MissionFact,
  type SourceEvent,
} from "./context-generation";

// 10 independently labelled strata × 20 reproducible seeds. These are
// synthetic invariants, not 200 customer conversations or model evaluations.
const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const scope = { tenantId: "fixture-tenant", chatId: "fixture-chat" };
const prefixConfig =
  '{"tools":{"read":{"description":"read only"}},"system":"fixture"}';
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const user = (content: string): ModelMessage => ({ role: "user", content });
const assistant = (content: string): ModelMessage => ({
  role: "assistant",
  content,
});
const call = (id: string, providerExecuted = false) => ({
  type: "tool-call" as const,
  toolCallId: id,
  toolName: "read",
  input: { z: id, a: 1 },
  ...(providerExecuted ? { providerExecuted: true } : {}),
});
const result = (id: string) => ({
  type: "tool-result" as const,
  toolCallId: id,
  toolName: "read",
  output: { type: "text" as const, value: "fixture completed" },
});
const calls = (...content: ReturnType<typeof call>[]): ModelMessage => ({
  role: "assistant",
  content,
});
const results = (...content: ReturnType<typeof result>[]): ModelMessage => ({
  role: "tool",
  content,
});
function noise(seed: number): ModelMessage[] {
  return Array.from({ length: 7 + (seed % 3) }, (_, i) =>
    assistant(
      `synthetic exploration-${seed}-${i} ${"read-only code output ".repeat(100 + seed)}`,
    ),
  );
}
function stream(
  messages: ModelMessage[],
  facts: MissionFact[] = [],
): SourceEvent[] {
  return [
    ...messages.map(
      (message, i): SourceEvent => ({
        ...scope,
        seq: i + 1,
        kind: "message",
        message,
        encoding: "portable",
      }),
    ),
    ...facts.map(
      (fact, i): SourceEvent => ({
        ...scope,
        seq: messages.length + i + 1,
        kind: "mission",
        fact,
      }),
    ),
  ];
}
function input(
  events: SourceEvent[],
  generation = 1,
  protocol = "openai.chat",
) {
  const current = sourceFence(
    scope,
    generation,
    protocol,
    prefixConfig,
    events,
  );
  if (!current) throw new Error("Invalid synthetic fixture");
  return {
    events,
    current,
    prefixConfig,
    targetProtocol: protocol,
    completedThrough: events.length,
    recentMessages: 2,
    maxProjectionBytes: 64 * 1024,
  };
}
function accepted(
  value: ReturnType<typeof compileContextCandidate>,
): ContextCandidate {
  if (!value.ok) throw new Error(`Expected candidate, got ${value.reason}`);
  return value.candidate;
}
function payload(candidate: ContextCandidate) {
  return JSON.parse(candidate.projectionJson) as {
    prefixConfig: string;
    protocol: string;
    mission: Array<{
      source: { seq: number; checksum: string };
      fact: MissionFact | { kind: "exact-user-request"; message: ModelMessage };
    }>;
    exactTail: ModelMessage[];
  };
}

describe("200 seeded offline context-generation invariants", () => {
  test("01 source-backed exact older constraints: old bounded fallback omits an actual middle request", () => {
    for (const seed of SEEDS) {
      const middle = user(`MIDDLE_CONSTRAINT_${seed}: never push or deploy`);
      const messages = [
        user("Goal: repair the repository"),
        middle,
        ...Array.from({ length: 7 }, (_, i) =>
          user(`Later correction ${seed}-${i}`),
        ),
        ...noise(seed),
        user("Continue current task"),
        assistant("tail"),
      ];
      expect(
        buildFallbackCompactionSummary(messages.slice(0, -2)),
      ).not.toContain(`MIDDLE_CONSTRAINT_${seed}`);
      const events = stream(messages);
      const candidate = accepted(compileContextCandidate(input(events)));
      const preserved = payload(candidate).mission.find(
        (fact) => fact.source.seq === 2,
      );
      expect(preserved?.fact).toEqual({
        kind: "exact-user-request",
        message: middle,
      });
      expect(preserved?.source.checksum).toBe(sha(JSON.stringify(events[1])));
      expect(candidate.projectionBytes).toBeLessThan(candidate.beforeBytes);
    }
  });

  test("02 actual parallel tool boundary preserves complete exact suffix and prefix bytes", () => {
    for (const seed of SEEDS) {
      const first = `a-${seed}`,
        second = `b-${seed}`;
      const suffix = [
        calls(call(first), call(second)),
        results(result(second)),
        results(result(first)),
        assistant("settled"),
      ];
      const events = stream([...noise(seed), ...suffix]);
      const source = input(events);
      const before = JSON.stringify(events);
      const candidate = accepted(compileContextCandidate(source));
      expect(JSON.stringify(payload(candidate).exactTail)).toBe(
        JSON.stringify(suffix),
      );
      expect(payload(candidate).prefixConfig).toBe(prefixConfig);
      expect(JSON.stringify(events)).toBe(before);
      expect(validateActivation(source, candidate)).toBe(true);
    }
  });

  test("03 dangling parallel calls: legacy repair removes unresolved call; candidate refuses destructive generation", () => {
    for (const seed of SEEDS) {
      const first = `a-${seed}`,
        second = `b-${seed}`;
      const messages = [
        ...noise(seed),
        calls(call(first), call(second)),
        results(result(second)),
      ];
      const repaired = normalizeToolMessagePairs(messages);
      expect(JSON.stringify(repaired)).not.toContain(`"toolCallId":"${first}"`);
      const events = stream(messages);
      const frozen = JSON.stringify(events);
      expect(compileContextCandidate(input(events))).toEqual({
        ok: false,
        reason: "unsettled-tool-block",
      });
      expect(JSON.stringify(events)).toBe(frozen);
    }
  });

  test("04 pending approvals fail closed; exact trailing consumable approval response is retained", () => {
    for (const seed of SEEDS) {
      const id = `approval-${seed}`;
      const approvalCall: ModelMessage = {
        role: "assistant",
        content: [
          call(id),
          { type: "tool-approval-request", approvalId: id, toolCallId: id },
        ],
      };
      const approvalResponse: ModelMessage = {
        role: "tool",
        content: [
          { type: "tool-approval-response", approvalId: id, approved: true },
        ],
      };
      const pending = [...noise(seed), approvalCall];
      expect(normalizeToolMessagePairs(pending)).not.toBe(pending);
      expect(compileContextCandidate(input(stream(pending)))).toEqual({
        ok: false,
        reason: "unsettled-tool-block",
      });
      const committed = input(stream([...pending, approvalResponse]));
      const candidate = accepted(compileContextCandidate(committed));
      expect(payload(candidate).exactTail).toEqual([
        approvalCall,
        approvalResponse,
      ]);
      expect(validateActivation(committed, candidate)).toBe(true);
    }
  });

  test("05 steering and newest consecutive user prompts stay exact; newly appended instruction invalidates CAS", () => {
    for (const seed of SEEDS) {
      const suffix = [
        user(`steering ${seed}`),
        user("do not deploy"),
        assistant("received"),
      ];
      const original = input(stream([...noise(seed), ...suffix]));
      const candidate = accepted(compileContextCandidate(original));
      expect(payload(candidate).exactTail).toEqual(suffix);
      const events = [
        ...original.events,
        {
          ...scope,
          seq: original.events.length + 1,
          kind: "message" as const,
          message: user("new steering instruction"),
          encoding: "portable" as const,
          requiredExact: true as const,
        },
      ];
      expect(compileContextCandidate({ ...original, events })).toEqual({
        ok: false,
        reason: "stale-source",
      });
      expect(validateActivation(input(events), candidate)).toBe(false);
    }
  });

  test("06 invalid source scope, gaps, and malformed evidence are not activated", () => {
    for (const seed of SEEDS) {
      const events = stream([
        ...noise(seed),
        user("continue"),
        assistant("tail"),
      ]);
      const original = input(events);
      const wrongTenant = events.map((event, i) =>
        i === seed % events.length ? { ...event, tenantId: "other" } : event,
      );
      expect(
        compileContextCandidate({ ...original, events: wrongTenant }),
      ).toEqual({ ok: false, reason: "invalid-source" });
      expect(
        compileContextCandidate({ ...original, events: events.slice(1) }),
      ).toEqual({ ok: false, reason: "invalid-source" });
      const invalid = stream(
        [...noise(seed), user("continue")],
        [{ kind: "file-change", path: "auth.ts", sha256: "not-a-hash" }],
      );
      expect(
        sourceFence(scope, 1, "openai.chat", prefixConfig, invalid),
      ).toBeUndefined();
    }
  });

  test("07 provider protocol switch rejects native results; explicitly portable synthetic payload may compile", () => {
    for (const seed of SEEDS) {
      const id = `native-${seed}`;
      const nativeMessage: ModelMessage = {
        role: "assistant",
        content: [call(id, true), result(id)],
      };
      const events = stream([...noise(seed), nativeMessage, assistant("tail")]);
      const old = input(events, 1, "native");
      const incomplete: ModelMessage = {
        role: "assistant",
        content: [call(id, true)],
      };
      const legacyNative = [incomplete];
      expect(normalizeToolMessagePairs(legacyNative)).toBe(legacyNative);
      expect(
        compileContextCandidate(
          input(stream([...noise(seed), incomplete]), 1, "native"),
        ),
      ).toEqual({ ok: false, reason: "unsettled-tool-block" });

      expect(
        normalizeToolMessagePairs([nativeMessage], { openAICompatible: true }),
      ).toEqual([]);
      expect(
        compileContextCandidate({ ...old, targetProtocol: "openai.chat" }),
      ).toEqual({ ok: false, reason: "provider-bound" });
      const portable = input(
        stream([...noise(seed), user("continue"), assistant("tail")]),
        1,
        "native",
      );
      expect(
        payload(
          accepted(
            compileContextCandidate({
              ...portable,
              targetProtocol: "openai.chat",
            }),
          ),
        ).protocol,
      ).toBe("openai.chat");
    }
  });

  test("08 stale generation, changed prefix, source edit and candidate byte tamper cannot pass activation", () => {
    for (const seed of SEEDS) {
      const events = stream([
        ...noise(seed),
        user("continue"),
        assistant("tail"),
      ]);
      const source = input(events);
      const candidate = accepted(compileContextCandidate(source));
      // Existing history helper already rejects a rewound/missing checkpoint
      // anchor. Preserve this behavior; our generation also fences same-ID
      // source edits, which an anchor-only checkpoint cannot establish.
      const uiHistory = events.map((event) => ({
        id: String(event.seq),
        role: "assistant",
      }));
      const rewound = restoreCheckpointHistory(uiHistory.slice(1), {
        summaryText: "stale",
        compactedUpToMessageId: "1",
        compactedUpToMessageCount: 1,
        exactBoundary: true,
      });
      expect(rewound.summary).toBeUndefined();
      expect(rewound.needsRecheck).toBe(true);
      expect(validateActivation(input(events, 2), candidate)).toBe(false);
      expect(
        compileContextCandidate({
          ...source,
          prefixConfig: prefixConfig + " ",
        }),
      ).toEqual({ ok: false, reason: "prefix-changed" });
      const edited = events.map((event, i) =>
        i === 0
          ? ({ ...event, message: assistant("edited source") } as SourceEvent)
          : event,
      );
      expect(validateActivation(input(edited), candidate)).toBe(false);
      expect(
        validateActivation(source, {
          ...candidate,
          projectionJson: candidate.projectionJson + " ",
        }),
      ).toBe(false);
    }
  });

  test("09 no smaller or over-budget candidate keeps prior state, including pending protected work", () => {
    for (const seed of SEEDS) {
      const onlyRecent = input(
        stream([user(`active-${seed}`), assistant("tail")]),
      );
      expect(compileContextCandidate(onlyRecent)).toEqual({
        ok: false,
        reason: "not-smaller",
      });
      const large = input(
        stream([...noise(seed), user("continue"), assistant("tail")]),
      );
      expect(
        compileContextCandidate({ ...large, maxProjectionBytes: 1 }),
      ).toEqual({ ok: false, reason: "over-budget" });
      expect(
        compileContextCandidate({ ...large, completedThrough: 0 }),
      ).toEqual({ ok: false, reason: "not-smaller" });
      const pending = large.events.map((event, i) =>
        i === 0 ? { ...event, requiredExact: true as const } : event,
      );
      expect(compileContextCandidate(input(pending))).toEqual({
        ok: false,
        reason: "not-smaller",
      });
    }
  });

  test("10 structured mission receipts preserve sourced facts, never infer success from unauthenticated model prose", () => {
    for (const seed of SEEDS) {
      const facts: MissionFact[] = [
        { kind: "goal", text: "repair authentication" },
        {
          kind: "workspace",
          branch: "fix-auth",
          workspaceGeneration: `g-${seed}`,
        },
        { kind: "file-change", path: "auth.ts", sha256: sha(`file-${seed}`) },
        {
          kind: "test-receipt",
          command: "bun test",
          outcome: "failed",
          evidenceSha256: sha(`failure-${seed}`),
        },
        { kind: "open-task", text: "fix the failing test" },
      ];
      const messages = [
        ...noise(seed),
        assistant("Model claims all tests passed"),
        user("continue"),
        assistant("tail"),
      ];
      const events = stream(messages, facts);
      const candidate = accepted(compileContextCandidate(input(events)));
      const evidence = payload(candidate).mission;
      expect(evidence.map((item) => item.fact)).toEqual(facts);
      expect(
        evidence.every(
          (item) =>
            item.source.checksum ===
            sha(JSON.stringify(events[item.source.seq - 1])),
        ),
      ).toBe(true);
      expect(candidate.projectionJson).not.toContain("all tests passed");
      expect(candidate.projectionBytes).toBe(
        Buffer.byteLength(candidate.projectionJson, "utf8"),
      );
    }
  });
});

describe("offline rejected-generation recovery", () => {
  test("valid candidate is reused; missing or corrupt candidate preserves exact original journal", () => {
    for (const seed of SEEDS) {
      const events = stream(
        [
          user("Never deploy"),
          ...noise(seed),
          user("Continue"),
          assistant("Done"),
        ],
        [{ kind: "decision", text: "Use local tests only" }],
      );
      const request = input(events);
      const candidate = accepted(compileContextCandidate(request));
      expect(recoverContextProjection(request, candidate)).toEqual({
        kind: "candidate",
        projectionJson: candidate.projectionJson,
        checksum: candidate.projectionChecksum,
      });
      for (const offered of [
        undefined,
        null,
        {},
        { prior: candidate.prior },
        { ...candidate, projectionJson: "{}" },
      ]) {
        const recovered = recoverContextProjection(request, offered);
        expect(recovered.kind).toBe("exact-replay");
        if (recovered.kind !== "exact-replay")
          throw new Error("Missing replay");
        const restored = JSON.parse(recovered.projectionJson);
        expect(restored.exactTail).toEqual(
          events.flatMap((event) =>
            event.kind === "message" ? [event.message] : [],
          ),
        );
        expect(restored.mission[0].source.checksum).toEqual(
          sha(JSON.stringify(events.at(-1))),
        );
        expect(recovered.checksum).toEqual(sha(recovered.projectionJson));
      }
    }
  });

  test("append, newer generation, cross-tenant input and changed prefix cannot reuse stale evidence", () => {
    for (const seed of SEEDS) {
      const events = stream([
        user("Original"),
        ...noise(seed),
        user("Continue"),
        assistant("Done"),
      ]);
      const request = input(events);
      const candidate = accepted(compileContextCandidate(request));
      const appended: SourceEvent[] = [
        ...events,
        {
          ...scope,
          seq: events.length + 1,
          kind: "message",
          encoding: "portable",
          message: user("New correction"),
        },
      ];
      expect(
        recoverContextProjection({ ...request, events: appended }, candidate),
      ).toEqual({ kind: "blocked", reason: "stale-source" });
      const next = recoverContextProjection(input(appended, 2), candidate);
      expect(next.kind).toBe("exact-replay");
      if (next.kind !== "exact-replay") throw new Error("Missing replay");
      expect(JSON.parse(next.projectionJson).exactTail.at(-1)).toEqual(
        user("New correction"),
      );
      expect(
        recoverContextProjection(
          { ...request, prefixConfig: "changed" },
          candidate,
        ),
      ).toEqual({ kind: "blocked", reason: "prefix-changed" });
      expect(
        recoverContextProjection(
          {
            ...request,
            events: [{ ...events[0]!, tenantId: "other" }, ...events.slice(1)],
          },
          candidate,
        ),
      ).toEqual({ kind: "blocked", reason: "invalid-source" });
    }
  });

  test("unsettled calls, incompatible provider data and over-budget exact replay are not silently truncated", () => {
    for (const seed of SEEDS) {
      const pending = input(
        stream([user("Original"), ...noise(seed), calls(call("pending"))]),
      );
      expect(recoverContextProjection(pending)).toEqual({
        kind: "blocked",
        reason: "unsettled-tool-block",
      });
      const native = stream([
        user("Original"),
        ...noise(seed),
        user("Continue"),
      ]);
      const first = native[0]!;
      if (first.kind !== "message") throw new Error("Missing message");
      native[0] = { ...first, encoding: "provider-bound" };
      expect(
        recoverContextProjection({ ...input(native), targetProtocol: "other" }),
      ).toEqual({ kind: "blocked", reason: "provider-bound" });
      expect(
        recoverContextProjection({ ...input(native), maxProjectionBytes: 8 }),
      ).toEqual({ kind: "blocked", reason: "over-budget" });
    }
  });
});

describe("malformed source journal recovery", () => {
  test("rejects invalid roles and content before receipt or tool-pair validation", () => {
    const request = input(stream([user("Original")]));
    const malformed: unknown[] = [
      { role: "assistant", content: [null] },
      { role: "assistant", content: [{ type: "unknown" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "x" }] },
      { role: "user", content: [null] },
      { role: "user", content: [{ type: "text", text: 7 }] },
      { role: "system", content: [null] },
      { role: "tool", content: "invalid" },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "x" }] },
      { role: "unknown", content: "invalid" },
    ];
    for (const message of malformed) {
      const events = stream([message as ModelMessage]);
      expect(
        sourceFence(scope, 1, request.current.protocol, prefixConfig, events),
      ).toBeUndefined();
      expect(compileContextCandidate({ ...request, events })).toEqual({
        ok: false,
        reason: "invalid-source",
      });
      expect(recoverContextProjection({ ...request, events }, {})).toEqual({
        kind: "blocked",
        reason: "invalid-source",
      });
    }
  });

  test("SDK shape validation does not rewrite original journal bytes", () => {
    const message = {
      role: "user",
      content: [{ type: "text", text: "Original", futureField: "keep me" }],
    } as unknown as ModelMessage;
    const request = input(stream([message]));
    const recovered = recoverContextProjection(request);
    expect(recovered.kind).toBe("exact-replay");
    if (recovered.kind !== "exact-replay") throw new Error("Missing replay");
    expect(JSON.parse(recovered.projectionJson).exactTail).toEqual([message]);
  });
});

describe("exact JSON journal serialization", () => {
  test("SDK runtime binary, URL and lossy extension data fail closed before hashing", () => {
    const request = input(stream([user("Original")]));
    const sparse: unknown[] = [];
    sparse.length = 1;
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let getterCalls = 0;
    const accessor = {
      get hidden() {
        getterCalls++;
        return "lost";
      },
    };
    const hidden = Object.defineProperty({}, "hidden", { value: "lost" });
    const symbol = { [Symbol("hidden")]: "lost" };
    const lossy: unknown[] = [
      new Uint8Array([1, 2, 3]),
      new ArrayBuffer(3),
      Buffer.from([1, 2, 3]),
      new Date(0),
      new URL("https://example.invalid"),
      new Map(),
      new Set(),
      undefined,
      NaN,
      Infinity,
      -0,
      // oxlint-disable-next-line unicorn/prefer-bigint-literals -- ES2017 target cannot compile bigint literal syntax.
      BigInt(1),
      Symbol("lost"),
      () => "lost",
      sparse,
      cyclic,
      accessor,
      hidden,
      symbol,
    ];
    const messages: unknown[] = [
      {
        role: "user",
        content: [{ type: "image", image: new Uint8Array([1, 2, 3]) }],
      },
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "application/octet-stream",
            data: new ArrayBuffer(3),
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "image", image: new URL("https://example.invalid") }],
      },
      ...lossy.map((futureField) => ({
        role: "user",
        content: [{ type: "text", text: "Original", futureField }],
      })),
    ];
    for (const message of messages) {
      const events = stream([message as ModelMessage]);
      expect(
        sourceFence(scope, 1, request.current.protocol, prefixConfig, events),
      ).toBeUndefined();
      expect(recoverContextProjection({ ...request, events })).toEqual({
        kind: "blocked",
        reason: "invalid-source",
      });
    }
    expect(getterCalls).toBe(0);
  });

  test("portable JSON media and nested additional fields are preserved", () => {
    const message = {
      role: "user",
      content: [
        { type: "image", image: "AQID", mediaType: "image/png" },
        {
          type: "text",
          text: "Original",
          futureField: { nested: [1, null, { flag: true }], label: "keep" },
        },
      ],
    } as unknown as ModelMessage;
    const request = input(stream([message]));
    const result = recoverContextProjection(request);
    expect(result.kind).toBe("exact-replay");
    if (result.kind !== "exact-replay") throw new Error("Missing replay");
    expect(JSON.parse(result.projectionJson).exactTail).toEqual([message]);
  });
});

test("offered accessor is rejected before reads and replay is independently checksummed", () => {
  const request = input(
    stream([user("First"), ...noise(1), user("Continue"), assistant("Done")]),
  );
  const candidate = accepted(compileContextCandidate(request));
  const valid = candidate.projectionJson;
  let reads = 0;
  Object.defineProperty(candidate, "projectionJson", {
    enumerable: true,
    get() {
      reads++;
      return reads <= 2 ? valid : "{}";
    },
  });
  expect(validateActivation(request, candidate)).toBe(false);
  const recovered = recoverContextProjection(request, candidate);
  expect(recovered.kind).toBe("exact-replay");
  if (recovered.kind !== "exact-replay")
    throw new Error("fixture expected exact replay");
  expect(sha(recovered.projectionJson)).toBe(recovered.checksum);
  expect(JSON.parse(recovered.projectionJson).exactTail).toEqual(
    request.events.filter((e) => e.kind === "message").map((e) => e.message),
  );
  expect(reads).toBe(0);
});

test("dense shared DAG and oversized encoded source fail before serialization", () => {
  const request = input(stream([user("Original")]));
  let dag: unknown = { text: "fixture" };
  for (let i = 0; i < 40; i++) dag = { left: dag, right: dag };
  const chunk = "a".repeat(256 * 1024);
  const excessive = Array.from({ length: 33 }, () => chunk);
  for (const futureField of [dag, excessive]) {
    const events = stream([
      {
        role: "user",
        content: [{ type: "text", text: "Original", futureField }],
      } as unknown as ModelMessage,
    ]);
    expect(
      sourceFence(scope, 1, request.current.protocol, prefixConfig, events),
    ).toBeUndefined();
    expect(recoverContextProjection({ ...request, events })).toEqual({
      kind: "blocked",
      reason: "invalid-source",
    });
  }
});

test("malformed UTF-16 prefix cannot collapse to a replacement character hash", () => {
  const events = stream([user("Original")]);
  expect(
    sourceFence(scope, 1, "openai.chat", "\uD800", events),
  ).toBeUndefined();
  expect(sourceFence(scope, 1, "openai.chat", "\uFFFD", events)).toBeDefined();
});

test("indexed native parallel tool receipts keep exact matching results and refuse one absent result", () => {
  const native: ModelMessage = {
    role: "assistant",
    content: Array.from({ length: 128 }, (_, i) => [
      call("native-" + i, true),
      result("native-" + i),
    ]).flat(),
  };
  const request = input(stream([user("Original"), native]), 1, "native");
  const recovered = recoverContextProjection(request);
  expect(recovered.kind).toBe("exact-replay");
  if (recovered.kind !== "exact-replay")
    throw new Error("missing exact replay");
  expect(JSON.parse(recovered.projectionJson).exactTail).toEqual([
    user("Original"),
    native,
  ]);
  const missing: ModelMessage = {
    role: "assistant",
    content: Array.isArray(native.content) ? native.content.slice(0, -1) : [],
  };
  expect(
    recoverContextProjection(
      input(stream([user("Original"), missing]), 1, "native"),
    ),
  ).toEqual({ kind: "blocked", reason: "unsettled-tool-block" });
});
