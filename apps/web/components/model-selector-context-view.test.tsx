import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { deriveContextWindowBreakdown } from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/context-usage-model";
import {
  ModelSelectorContextView,
  type ModelSelectorContextInfo,
} from "./model-selector-context-view";

const noop = () => {};
const empty = deriveContextWindowBreakdown([], "fixture", [
  {
    id: "fixture",
    provider: "fixture",
    label: "Fixture",
    shortLabel: "Fixture",
    contextWindow: 100_000,
  },
]);
const info: ModelSelectorContextInfo = {
  modelName: "Fixture",
  provenance: empty.provenance,
  usedTokens: 0,
  currentUsageAvailable: false,
  contextLimitAvailable: true,
  maxTokens: empty.max,
  freeTokens: empty.free,
  bufferTokens: empty.buffer,
  pct: empty.pct,
  warn: false,
  segments: [],
  detailed: false,
  sessionTotals: empty.sessionTotals,
  compactionCount: 0,
  messageCount: 0,
};

describe("restored model selector context details", () => {
  test("missing measurements do not masquerade as a zero-percent window", () => {
    const html = renderToStaticMarkup(
      <ModelSelectorContextView info={info} onBack={noop} />,
    );
    expect(html).toContain("Awaiting context usage");
    expect(html).toContain("No recorded token usage yet");
    expect(html).not.toContain(">0%</span>");
    expect(html).not.toContain("Compact conversation");
    expect(html).toContain('aria-label="Back to model selection"');
  });
  test("unknown cost with no recorded tokens is explicit, not hidden or rendered as zero", () => {
    const html = renderToStaticMarkup(
      <ModelSelectorContextView
        info={{
          ...info,
          sessionTotals: { ...info.sessionTotals, costUnverified: true },
        }}
        onBack={noop}
      />,
    );
    expect(html).toContain("No recorded token usage yet");
    expect(html).toContain("Cost unverified");
    expect(html).not.toContain("$0.00");
    expect(html).toContain("not the final total");
    const positive = renderToStaticMarkup(
      <ModelSelectorContextView
        info={{
          ...info,
          sessionTotals: {
            ...info.sessionTotals,
            costUnverified: true,
            costSource: "gateway",
            costUsd: 0.05,
          },
        }}
        onBack={noop}
      />,
    );
    expect(positive).toContain("No recorded token usage yet");
    expect(positive).toContain("Recorded cost (incomplete)");
    expect(positive).toContain("$0.05");
  });
  test("recorded partial and mixed partial estimate labels are visible next to their amounts", () => {
    for (const [costSource, label] of [
      ["gateway", "Recorded cost (incomplete)"],
      ["mixed", "Estimated cost (incomplete)"],
    ] as const) {
      const html = renderToStaticMarkup(
        <ModelSelectorContextView
          info={{
            ...info,
            sessionTotals: {
              ...info.sessionTotals,
              totalTokens: 10,
              costUsd: 0.05,
              costSource,
              costUnverified: true,
            },
          }}
          onBack={noop}
        />,
      );
      expect(html).toContain(label);
      expect(html).toContain("$0.05");
      expect(html).not.toContain("lower bound");
    }
  });
  test("a busy conversation cannot request compaction from the selector", () => {
    const html = renderToStaticMarkup(
      <ModelSelectorContextView
        info={{ ...info, messageCount: 2, isBusy: true, onCompact: noop }}
        onBack={noop}
      />,
    );
    expect(html).toContain("Compact conversation");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>/);
  });
});
