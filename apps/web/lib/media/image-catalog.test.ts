import { expect, test } from "bun:test";
import {
  isGatewayImageGenerationEnabled,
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
    { cost: { image: NaN } },
    { cost: { image: 101 } },
    { image_sizes: ["auto"] },
    { image_default_size: "auto" },
    { image_sizes: [] },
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
