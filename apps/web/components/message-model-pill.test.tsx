import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebAgentMessageMetadata } from "@/app/types";
import { MessageModelPill } from "./message-model-pill";

const modelOptions = [
  {
    id: "gpt-4",
    label: "Synthetic model",
    shortLabel: "Synthetic",
    provider: "openai",
    cost: { input: 1, output: 2 },
  },
];
function render(metadata: WebAgentMessageMetadata, options = modelOptions) {
  return renderToStaticMarkup(
    <MessageModelPill
      metadata={{ modelId: "gpt-4", ...metadata }}
      modelOptions={options}
    />,
  );
}

test("actual rendered usage pill distinguishes confirmed zero, unknown, partial and legacy price estimates", () => {
  const knownZero = render({ totalMessageCost: 0 });
  expect(knownZero).toContain("$0");
  expect(knownZero).toContain("Base model cost");
  const missing = render({
    totalMessageUsage: {} as NonNullable<
      WebAgentMessageMetadata["totalMessageUsage"]
    >,
    usageCostUnverified: true,
  });
  expect(missing).not.toContain("$0");
  const knownUsage = {
    inputTokens: 10000,
    outputTokens: 5,
    totalTokens: 10005,
  } as NonNullable<WebAgentMessageMetadata["totalMessageUsage"]>;
  const unpriced = render({
    totalMessageUsage: knownUsage,
    usageCostUnverified: true,
    stepBreakdown: [
      {
        stepNumber: 1,
        finishReason: "stop",
        modelId: "gpt-4",
        usage: knownUsage,
        usageCostUnverified: true,
      },
    ],
  });
  expect(unpriced).not.toContain("$0");
  const partial = render({
    totalMessageCost: 0.00001,
    totalMessageUsage: knownUsage,
    usageCostUnverified: true,
  });
  expect(partial).toContain("$0.0001");
  expect(partial).toContain("lower bound");
  expect(render({ totalMessageUsage: knownUsage })).toContain(
    "Estimated base model cost",
  );
});

test("historical invalid costs cannot be repriced, summed into a complete total or rendered as currency", () => {
  const usage = {
    inputTokens: 10000,
    outputTokens: 5,
    totalTokens: 10005,
  } as NonNullable<WebAgentMessageMetadata["totalMessageUsage"]>;
  for (const cost of [-1, NaN, Infinity]) {
    const step = {
      stepNumber: 1,
      finishReason: "stop" as const,
      modelId: "gpt-4",
      usage,
      cost,
    };
    const metadata = { totalMessageUsage: usage, stepBreakdown: [step] };
    expect(render(metadata)).not.toContain("base model cost");
    expect(
      render({
        ...metadata,
        stepBreakdown: [step, { ...step, stepNumber: 2, cost: 2 }],
      }),
    ).not.toContain("base model cost");
    expect(
      render({ totalMessageCost: cost, totalMessageUsage: usage }),
    ).not.toContain("base model cost");
    expect(
      render({ totalMessageUsage: usage }, [
        { ...modelOptions[0]!, cost: { input: cost, output: 2 } },
      ]),
    ).not.toContain("base model cost");
    expect(
      render({ ...metadata, stepBreakdown: [{ ...step, cost: undefined }] }, [
        { ...modelOptions[0]!, cost: { input: cost, output: 2 } },
      ]),
    ).not.toContain("base model cost");
  }
  expect(
    render({
      stepBreakdown: [
        {
          stepNumber: 1,
          finishReason: "stop",
          modelId: "gpt-4",
          usage,
          cost: 0,
        },
      ],
    }),
  ).toContain("$0");
  expect(
    render({
      stepBreakdown: [
        { stepNumber: 1, finishReason: "stop", modelId: "gpt-4", usage },
      ],
    }),
  ).toContain("Estimated base model cost");
  expect(
    render({
      stepBreakdown: [1, 2].map((stepNumber) => ({
        stepNumber,
        finishReason: "stop",
        modelId: "gpt-4",
        usage,
        cost: Number.MAX_VALUE,
      })),
    }),
  ).not.toContain("base model cost");
});
