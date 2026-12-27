import { expect, test } from "bun:test";
import {
  isGatewayImageGenerationEnabled,
  quoteImagePair,
  formatImageRetailRange,
  parseGatewayImageCatalog,
} from "./image-catalog";
import type { AvailableModel } from "@/lib/models";

const image: AvailableModel = {
  id: "gpt-image-flare",
  name: "Flare",
  owned_by: "conifer",
  modelType: "image",
  protocols: ["openai-images"],
  image_sizes: ["1024x1024", "1536x1024"],
  image_default_size: "1024x1024",
  cost: { image: 0.02472 },
};

test("only accepts a uniquely identified image model with bounded exact price and size", () => {
  expect(parseGatewayImageCatalog([image])).toEqual([
    {
      id: image.id,
      name: "Flare",
      provider: "conifer",
      costMicros: 24720,
      sizes: ["1024x1024", "1536x1024"],
      defaultSize: "1024x1024",
    },
  ]);
  for (const mutation of [
    { modelType: "language" },
    { protocols: ["openai-chat"] },
    { protocols: ["openai-images", "openai-chat"] },
    { cost: { input: 0.02472 } },
    { cost: { image: -1 } },
    { cost: { image: 0 } },
    { cost: { image: 0.00000001 } },
    { cost: { image: 0.0000000000001 } },
    { cost: { image: 0.0247200000005 } },
    { cost: { image: NaN } },
    { cost: { image: 101 } },
    { image_sizes: ["auto"] },
    { image_sizes: ["4097x1"], image_default_size: "4097x1" },
    { image_sizes: ["001x1"], image_default_size: "001x1" },
    { image_default_size: "auto" },
    { image_sizes: [] },
    { image_quality: "unknown" },
    { image_sizes: ["1024x1024", "1024x1024"] },
  ])
    expect(parseGatewayImageCatalog([{ ...image, ...mutation }])).toEqual([]);
  expect(
    parseGatewayImageCatalog([image, { ...image, cost: { image: 0.1 } }]),
  ).toEqual([]);
});

test("environment flag cannot activate before shared account reservations are verified", () => {
  const original = process.env.ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED;
  try {
    process.env.ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED = "true";
    expect(isGatewayImageGenerationEnabled()).toBe(false);
  } finally {
    if (original === undefined)
      delete process.env.ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED;
    else process.env.ENTRY_GATEWAY_IMAGE_GENERATION_ENABLED = original;
  }
});

test("eligible gateway model may advertise a nonstandard explicit bounded size", () => {
  expect(
    parseGatewayImageCatalog([
      {
        ...image,
        image_sizes: ["512x512", "1920x1080"],
        image_default_size: "512x512",
      },
    ]),
  ).toMatchObject([
    { sizes: ["512x512", "1920x1080"], defaultSize: "512x512" },
  ]);
});

test("matrix price always matches exact selected size/quality pair and default tuple", () => {
  const matrix: AvailableModel = {
    ...image,
    image_quality: undefined,
    image_sizes: ["1024x1024", "1536x1024"],
    image_default_size: "1024x1024",
    image_qualities: ["low", "high"],
    image_default_quality: "low",
    image_quote_version: "a".repeat(64),
    cost: { image: 0.02472 },
    image_tariffs: [
      { size: "1024x1024", quality: "low", cost_usd: 0.02472 },
      { size: "1536x1024", quality: "low", cost_usd: 0.01992 },
      { size: "1024x1024", quality: "high", cost_usd: 0.107 },
    ],
  };
  const [model] = parseGatewayImageCatalog([matrix]);
  expect(model).toBeDefined();
  expect(formatImageRetailRange(model!)).toBe("$0.01992–$0.107");
  expect(quoteImagePair(model!, "1024x1024", "high")).toEqual({
    size: "1024x1024",
    quality: "high",
    costMicros: 107000,
    quoteVersion: "a".repeat(64),
  });
  expect(quoteImagePair(model!, "1536x1024", "high")).toBeNull();
  expect(
    parseGatewayImageCatalog([
      {
        ...matrix,
        image_qualities: ["low", "foo"],
        image_tariffs: [
          { size: "1024x1024", quality: "low", cost_usd: 0.02472 },
          { size: "1536x1024", quality: "foo", cost_usd: 0.01992 },
        ],
      },
    ]),
  ).toEqual([]);
  expect(quoteImagePair(model!, "1536x1024")).toMatchObject({
    quality: "low",
    costMicros: 19920,
  });
  expect(
    parseGatewayImageCatalog([{ ...matrix, cost: { image: 0.01992 } }]),
  ).toEqual([]);
  expect(
    parseGatewayImageCatalog([{ ...matrix, image_quote_version: "invalid" }]),
  ).toEqual([]);
  expect(
    parseGatewayImageCatalog([{ ...matrix, image_tariffs: null }]),
  ).toEqual([]);
  expect(
    parseGatewayImageCatalog([
      { ...matrix, image_default_quality: "unsupported" },
    ]),
  ).toEqual([]);
  expect(
    parseGatewayImageCatalog([
      {
        ...matrix,
        image_tariffs: [
          ...(matrix.image_tariffs as unknown[]),
          { size: "1024x1024", quality: "low", cost_usd: 0.1 },
        ],
      },
    ]),
  ).toEqual([]);
});
