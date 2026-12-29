import { expect, test } from "bun:test";
import { parseStagedImageModels } from "./staged-image-catalog";

const fixture = (id: string) => ({
  id,
  protocol: "openai-images",
  source: "configured",
  enabled: false,
  upstreamApiKeyEnv: "PRIVATE_KEY_NAME",
  upstreamBaseURL: "https://private.invalid",
  cost: { image: 0.025 },
  image_sizes: ["1536x1024"],
  image_default_size: "1536x1024",
  image_default_quality: "low",
  image_quote_version: "a".repeat(64),
  image_tariffs: [
    {
      size: "1536x1024",
      quality: "low",
      retail_cost_usd: 0.025,
      provider_max_cost_usd: 0.024,
    },
  ],
});
test("project configured retail matrix and omit duplicate, malformed and nonimage rows", () => {
  const result = parseStagedImageModels({
    routes: [
      fixture("staged"),
      {
        ...fixture("qualities-only"),
        image_tariffs: undefined,
        image_default_quality: undefined,
        image_quote_version: undefined,
        image_qualities: ["low"],
      },
      { ...fixture("mismatched-qualities"), image_qualities: ["high"] },
      fixture("duplicate"),
      { ...fixture("duplicate"), protocol: "openai-chat" },
      { ...fixture("broken"), image_quote_version: "unknown" },
      { ...fixture("negative"), cost: { image: -0.025 } },
      { ...fixture("discovered"), source: "discovered" },
      {
        ...fixture("bad-matrix"),
        image_tariffs: [
          { size: "1536x1024", quality: "low", retail_cost_usd: 0.02 },
        ],
      },
    ],
  });
  expect(result?.map((model) => model.id)).toEqual(["staged"]);
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("private.invalid");
  expect(serialized).not.toContain("PRIVATE_KEY_NAME");
  expect(serialized).not.toContain("provider_max");
  expect(result?.[0]?.costMicros).toBe(25000);
});
test("malformed or oversized route envelopes cannot masquerade as a catalog", () => {
  expect(parseStagedImageModels(null)).toBeNull();
  expect(parseStagedImageModels({ routes: {} })).toBeNull();
  expect(
    parseStagedImageModels({
      routes: Array.from({ length: 2001 }, () => fixture("a")),
    }),
  ).toBeNull();
});
