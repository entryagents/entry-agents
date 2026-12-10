import { describe, expect, test } from "bun:test";
import {
  aggregateTurnSpeedFromSteps,
  extractModelDeltaText,
  formatTtft,
  TurnSpeedTracker,
} from "./speed-tracker";

describe("extractModelDeltaText", () => {
  test("extracts non-empty text from all model output delta types", () => {
    expect(extractModelDeltaText({ type: "text-delta", text: "Hello" })).toBe(
      "Hello",
    );
    expect(extractModelDeltaText({ type: "text-delta", delta: " world" })).toBe(
      " world",
    );
    expect(extractModelDeltaText({ type: "text-delta", textDelta: "!" })).toBe(
      "!",
    );
    expect(
      extractModelDeltaText({ type: "reasoning-delta", text: "thinking..." }),
    ).toBe("thinking...");
    expect(
      extractModelDeltaText({
        type: "tool-input-delta",
        inputTextDelta: '{"command":"ls"}',
      }),
    ).toBe('{"command":"ls"}');
    expect(
      extractModelDeltaText({
        type: "tool-call-delta",
        argsTextDelta: '{"path":"a.ts"}',
      }),
    ).toBe('{"path":"a.ts"}');
  });

  test("strictly ignores empty keepalives, handshake frames, start events, and tool results", () => {
    expect(extractModelDeltaText(null)).toBeNull();
    expect(extractModelDeltaText({ type: "text-delta", text: "" })).toBeNull();
    expect(extractModelDeltaText({ type: "text-delta", delta: "" })).toBeNull();
    expect(
      extractModelDeltaText({ type: "reasoning-delta", delta: "" }),
    ).toBeNull();
    expect(
      extractModelDeltaText({ type: "tool-input-delta", inputTextDelta: "" }),
    ).toBeNull();
    expect(extractModelDeltaText({ type: "start", content: "" })).toBeNull();
    expect(extractModelDeltaText({ type: "start-step" })).toBeNull();
    expect(extractModelDeltaText({ type: "text-start", id: "1" })).toBeNull();
    expect(
      extractModelDeltaText({ type: "reasoning-start", id: "1" }),
    ).toBeNull();
    expect(
      extractModelDeltaText({
        type: "tool-result",
        text: "massive bash stdout",
      }),
    ).toBeNull();
  });
});

describe("TurnSpeedTracker", () => {
  test("slow bash tool immunity: 2200ms TTFT, 583 tokens over 650ms across 20 chunks, then 15000ms bash execution", () => {
    let clock = 1000;
    const tracker = new TurnSpeedTracker({ now: () => clock });

    tracker.markModelCallStart();

    // 2,200ms prompt prefill / TTFT
    clock += 2200;

    // Step 1: 20 chunks streaming across 650ms (583 tokens -> ~29 tok/chunk would exceed MAX_TOKENS_PER_CHUNK=12; use 60 chunks for realistic ~9.7 tok/chunk)
    const stepGap = 650 / 59;
    for (let i = 0; i < 60; i++) {
      tracker.onStreamChunk({
        type: "text-delta",
        text: i === 0 ? "Sure" : " token ",
      });
      if (i < 59) {
        clock += stepGap;
      }
    }

    // 15,000ms bash tool execution — emits tool-result, no model output deltas
    clock += 15_000;
    tracker.onStreamChunk({
      type: "tool-result",
      output: "exit code 0",
    });

    const result = tracker.finalizeStep({ outputTokens: 583 });
    expect(result.ttftMs).toBe(2200);
    expect(result.decodeMs).toBe(650);
    // (583 - 1) / 0.65 = 895.38 -> 895 tok/s (NOT 32 tok/s)
    expect(result.decodeTokPerSec).toBeGreaterThanOrEqual(880);
    expect(result.decodeTokPerSec).toBeLessThanOrEqual(905);
  });

  test("21-step turn aggregation: ~180s wall clock with 2.5s TTFT + 6s bash per step reports true ~500 tok/s", () => {
    let clock = 0;
    const tracker = new TurnSpeedTracker({ now: () => clock });

    // 21 steps, total 6,056 output tokens (~288.38 tokens/step)
    const stepOutputs = Array.from({ length: 21 }, (_, idx) =>
      idx < 8 ? 289 : 288,
    );
    expect(stepOutputs.reduce((a, b) => a + b, 0)).toBe(6056);

    const stepResults = [];
    for (let s = 0; s < 21; s++) {
      tracker.markModelCallStart();
      // Vary TTFT slightly around 2500ms (step 1 = 2100ms, step 21 = 2900ms, avg = 2500ms)
      const stepTtft = 2100 + s * 40;
      clock += stepTtft;

      // Stream post-first tokens at 500 tok/s across 30 chunks (~9.6 tok/chunk)
      const outTokens = stepOutputs[s]!;
      const postFirstTokens = outTokens - 1;
      const targetDecodeMs = (postFirstTokens / 500) * 1000;
      const chunkGap = targetDecodeMs / 29;

      for (let c = 0; c < 30; c++) {
        tracker.onStreamChunk({ type: "text-delta", text: "abc" });
        if (c < 29) {
          clock += chunkGap;
        }
      }

      // 6,000ms bash execution after model finishes decoding
      clock += 6000;
      stepResults.push(tracker.finalizeStep({ outputTokens: outTokens }));
    }

    // Total wall clock is > 180s
    expect(clock).toBeGreaterThan(180_000);

    const summary = tracker.getTurnSummary();
    expect(summary.firstStepTtftMs).toBe(2100);
    expect(summary.avgTtftMs).toBe(2500);
    expect(summary.totalTtftMs).toBe(52_500);
    expect(summary.decodeTokPerSec).toBeGreaterThanOrEqual(495);
    expect(summary.decodeTokPerSec).toBeLessThanOrEqual(505);

    // Durable multi-segment aggregation helper matches TurnSpeedTracker exactly
    const aggregated = aggregateTurnSpeedFromSteps(
      stepResults.map((r) => ({
        ttftMs: r.ttftMs,
        decodeMs: r.decodeMs,
        tps: r.decodeTokPerSec,
        decodeTokens: r.decodeTokens,
      })),
    );
    expect(aggregated).toEqual(summary);
  });

  test("tool-call-only and reasoning-only steps record TTFT and decode speed without text-delta", () => {
    let clock = 500;
    const tracker = new TurnSpeedTracker({ now: () => clock });

    // Step 1: reasoning-delta only (10 chunks across 200ms)
    tracker.markModelCallStart();
    clock += 900;
    for (let i = 0; i < 10; i++) {
      tracker.onStreamChunk({ type: "reasoning-delta", text: "step " });
      if (i < 9) clock += 200 / 9;
    }
    const r1 = tracker.finalizeStep({ outputTokens: 101 });
    expect(r1.ttftMs).toBe(900);
    expect(r1.decodeMs).toBe(200);
    expect(r1.decodeTokPerSec).toBe(500);

    // Step 2: tool-input-delta only (10 chunks across 200ms)
    tracker.markModelCallStart();
    clock += 1200;
    for (let i = 0; i < 10; i++) {
      tracker.onStreamChunk({
        type: "tool-input-delta",
        inputTextDelta: '"ab"',
      });
      if (i < 9) clock += 200 / 9;
    }
    clock += 4000; // slow tool exec
    const r2 = tracker.finalizeStep({ outputTokens: 81 });
    expect(r2.ttftMs).toBe(1200);
    expect(r2.decodeMs).toBe(200);
    expect(r2.decodeTokPerSec).toBe(400);
  });

  test("empty handshake / keepalive frames do not trigger TTFT prematurely", () => {
    let clock = 100;
    const tracker = new TurnSpeedTracker({ now: () => clock });
    tracker.markModelCallStart();

    clock += 50;
    tracker.onStreamChunk({ type: "start", content: "" });
    tracker.onStreamChunk({ type: "start-step" });
    tracker.onStreamChunk({ type: "text-start", id: "t1" });
    tracker.onStreamChunk({ type: "text-delta", delta: "" });

    clock += 1450; // real first token arrives at 1500ms after markModelCallStart
    for (let i = 0; i < 6; i++) {
      tracker.onStreamChunk({ type: "text-delta", text: "Hi" });
      if (i < 5) clock += 40;
    }

    const res = tracker.finalizeStep({ outputTokens: 21 });
    expect(res.ttftMs).toBe(1500);
    expect(res.decodeMs).toBe(200);
    expect(res.decodeTokPerSec).toBe(100);
  });

  test("short/burst guard returns decodeTokPerSec: null on 1-2 chunk or <100ms burst while keeping accurate TTFT", () => {
    let clock = 0;
    const tracker = new TurnSpeedTracker({ now: () => clock });

    // Single burst 2-chunk 12ms response (would otherwise spike to thousands of tok/s)
    tracker.markModelCallStart();
    clock += 1800;
    tracker.onStreamChunk({ type: "tool-input-delta", delta: '{"cmd":"pwd"}' });
    clock += 12;
    tracker.onStreamChunk({ type: "tool-input-delta", delta: "}" });

    const burst = tracker.finalizeStep({ outputTokens: 40 });
    expect(burst.ttftMs).toBe(1800);
    expect(burst.decodeMs).toBe(12);
    expect(burst.decodeTokPerSec).toBeNull();
    expect(tracker.getTurnSummary().decodeTokPerSec).toBeNull();
    expect(tracker.getTurnSummary().firstStepTtftMs).toBe(1800);
  });

  test("retry reset clears stale timestamps cleanly and respects sdkTtftMs override", () => {
    let clock = 0;
    const tracker = new TurnSpeedTracker({ now: () => clock });

    // First attempt fails after 3000ms
    tracker.markModelCallStart();
    clock += 3000;
    tracker.onStreamChunk({ type: "text-delta", text: "partial" });

    // Retry resets all step cursors cleanly
    tracker.markModelCallStart();
    clock += 600;
    for (let i = 0; i < 6; i++) {
      tracker.onStreamChunk({ type: "text-delta", text: "A" });
      if (i < 5) clock += 40;
    }

    const res = tracker.finalizeStep({ outputTokens: 41 });
    expect(res.ttftMs).toBe(600);
    expect(res.decodeMs).toBe(200);
    expect(res.decodeTokPerSec).toBe(200);

    // SDK v7 performance.timeToFirstOutputMs override
    tracker.markModelCallStart();
    clock += 500;
    for (let i = 0; i < 6; i++) {
      tracker.onStreamChunk({ type: "text-delta", text: "X" });
      if (i < 5) clock += 25;
    }
    const withSdk = tracker.finalizeStep({
      outputTokens: 31,
      sdkTtftMs: 412.6,
    });
    expect(withSdk.ttftMs).toBe(413);
  });

  test("Muse Ember 1.1 5-step hidden-reasoning trace reports ~218 tok/s instead of 843–1914 tok/s", () => {
    let clock = 0;
    const tracker = new TurnSpeedTracker({ now: () => clock });

    // Step 1: 143 out, 54 hidden reasoning, 89 visible in 4 chunks / 74ms (buffered tool-call dump)
    tracker.markModelCallStart();
    clock += 2100;
    for (let i = 0; i < 4; i++) {
      tracker.onStreamChunk({
        type: "tool-input-delta",
        inputTextDelta: '{"query":"sightline"}',
      });
      if (i < 3) clock += 74 / 3;
    }
    const s1 = tracker.finalizeStep({ outputTokens: 143, reasoningTokens: 54 });
    expect(s1.includesHiddenReasoning).toBe(true);
    expect(s1.decodeTokPerSec).toBeNull(); // NOT 1914

    // Step 2: 191 out, 101 hidden reasoning, 90 visible in 3 chunks / 40ms -> null
    tracker.markModelCallStart();
    clock += 1900;
    for (let i = 0; i < 3; i++) {
      tracker.onStreamChunk({
        type: "tool-input-delta",
        inputTextDelta: "abc",
      });
      if (i < 2) clock += 20;
    }
    const s2 = tracker.finalizeStep({
      outputTokens: 191,
      reasoningTokens: 101,
    });
    expect(s2.includesHiddenReasoning).toBe(true);
    expect(s2.decodeTokPerSec).toBeNull();

    // Step 3: 184 out, 133 hidden reasoning, 51 visible in 3 chunks / 35ms -> null
    tracker.markModelCallStart();
    clock += 1800;
    for (let i = 0; i < 3; i++) {
      tracker.onStreamChunk({
        type: "tool-input-delta",
        inputTextDelta: "xyz",
      });
      if (i < 2) clock += 17.5;
    }
    const s3 = tracker.finalizeStep({
      outputTokens: 184,
      reasoningTokens: 133,
    });
    expect(s3.includesHiddenReasoning).toBe(true);
    expect(s3.decodeTokPerSec).toBeNull();

    // Step 4: 532 out, 372 hidden reasoning, 160 visible in 45 chunks / 805ms -> ~196 tok/s (NOT 659)
    tracker.markModelCallStart();
    clock += 2600;
    for (let i = 0; i < 45; i++) {
      tracker.onStreamChunk({
        type: "text-delta",
        text: i === 0 ? "Here" : " word",
      });
      if (i < 44) clock += 805 / 44;
    }
    const s4 = tracker.finalizeStep({
      outputTokens: 532,
      reasoningTokens: 372,
    });
    expect(s4.includesHiddenReasoning).toBe(true);
    expect(s4.decodeMs).toBe(805);
    expect(s4.decodeTokPerSec).toBeGreaterThanOrEqual(190);
    expect(s4.decodeTokPerSec).toBeLessThanOrEqual(205);

    // Step 5: 159 out, 115 hidden reasoning, 44 visible in 18 chunks / 114ms -> ~368 tok/s (NOT 1377)
    tracker.markModelCallStart();
    clock += 2200;
    for (let i = 0; i < 18; i++) {
      tracker.onStreamChunk({
        type: "text-delta",
        text: i === 0 ? "Done" : " ok",
      });
      if (i < 17) clock += 114 / 17;
    }
    const s5 = tracker.finalizeStep({
      outputTokens: 159,
      reasoningTokens: 115,
    });
    expect(s5.includesHiddenReasoning).toBe(true);
    expect(s5.decodeMs).toBe(114);
    expect(s5.decodeTokPerSec).toBeGreaterThanOrEqual(360);
    expect(s5.decodeTokPerSec).toBeLessThanOrEqual(385);

    // Turn summary across the 5 steps -> ~218 tok/s (NOT 843)
    const summary = tracker.getTurnSummary();
    expect(summary.decodeTokPerSec).toBeGreaterThanOrEqual(210);
    expect(summary.decodeTokPerSec).toBeLessThanOrEqual(228);
  });

  test("streamed reasoning (DeepSeek/GLM) uses full outputTokens when reasoning-delta streams verbatim", () => {
    let clock = 0;
    const tracker = new TurnSpeedTracker({ now: () => clock });
    tracker.markModelCallStart();
    clock += 1200;

    // 30 reasoning chunks totaling 240 chars (>= 100 * 1.2 = 120) over 300ms
    for (let i = 0; i < 30; i++) {
      tracker.onStreamChunk({ type: "reasoning-delta", text: "thinking" });
      clock += 10;
    }
    // 10 visible text chunks over 100ms
    for (let i = 0; i < 10; i++) {
      tracker.onStreamChunk({ type: "text-delta", text: "answer" });
      if (i < 9) clock += 100 / 9;
    }

    const res = tracker.finalizeStep({
      outputTokens: 160,
      reasoningTokens: 100,
    });
    expect(res.includesHiddenReasoning).toBe(false);
    expect(res.decodeMs).toBe(400);
    // Uses full ~158 post-first tokens / 0.4s ≈ 395 tok/s
    expect(res.decodeTokPerSec).toBeGreaterThanOrEqual(385);
    expect(res.decodeTokPerSec).toBeLessThanOrEqual(405);
  });

  test("summarized reasoning (25 chars for 300 billed reasoning tokens) treats reasoning as hidden", () => {
    let clock = 0;
    const tracker = new TurnSpeedTracker({ now: () => clock });
    tracker.markModelCallStart();
    clock += 1800;

    // Tiny reasoning summary (25 chars << 300 * 1.2 = 360)
    tracker.onStreamChunk({
      type: "reasoning-delta",
      text: "Analyzed the codebase....",
    });
    clock += 50;

    // 20 visible chunks for 80 visible tokens over 400ms
    for (let i = 0; i < 20; i++) {
      tracker.onStreamChunk({ type: "text-delta", text: "text" });
      if (i < 19) clock += 400 / 19;
    }

    const res = tracker.finalizeStep({
      outputTokens: 380,
      reasoningTokens: 300,
    });
    expect(res.includesHiddenReasoning).toBe(true);
    expect(res.decodeMs).toBe(400);
    // Uses only 80 visible tokens (~79 post-first / 0.4s ≈ 198 tok/s), NOT 380/0.4s = 950 tok/s
    expect(res.decodeTokPerSec).toBeGreaterThanOrEqual(190);
    expect(res.decodeTokPerSec).toBeLessThanOrEqual(205);
  });
});

describe("formatTtft", () => {
  test("formats sub-second, single-digit seconds, multi-digit seconds, and invalid values", () => {
    expect(formatTtft(420)).toBe("420ms");
    expect(formatTtft(0)).toBe("0ms");
    expect(formatTtft(999)).toBe("999ms");
    expect(formatTtft(1000)).toBe("1.00s");
    expect(formatTtft(2350)).toBe("2.35s");
    expect(formatTtft(12_400)).toBe("12.4s");
    expect(formatTtft(null)).toBe("—");
    expect(formatTtft(undefined)).toBe("—");
    expect(formatTtft(Number.NaN)).toBe("—");
    expect(formatTtft(-50)).toBe("—");
  });
});
