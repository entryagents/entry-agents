import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { normalizeToolMessagePairs } from "@entry-agents/agent/tool-message-pairing";
import { buildFallbackCompactionSummary } from "../helpers";
import { restoreCheckpointHistory } from "../continuation";
import {
  compileContextCandidate,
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
