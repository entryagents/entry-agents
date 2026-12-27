import { beforeEach, expect, mock, test } from "bun:test";
let userChoice: string | null = null;
let unavailable = false;
let calls = 0;
mock.module("server-only", () => ({}));
mock.module("./image-model-policy-store", () => ({
  readPreferredImageModelId: async () => {
    if (unavailable) throw new Error("fixture unavailable");
    return userChoice;
  },
}));
mock.module("./generate-image", () => ({
  generateImageAsset: async () => {
    calls++;
    return { url: "fixture", mimeType: "image/png", model: "legacy" };
  },
}));
const { legacyImageContext } = await import("./legacy-image-context");
const input = {
  prompt: "fixture",
  aspectRatio: "1:1" as const,
  toolCallId: "fixture-call",
};
beforeEach(() => {
  userChoice = null;
  unavailable = false;
  calls = 0;
});
test("existing explicit legacy mode works only with no saved gateway selection", async () => {
  expect(await legacyImageContext("owner").generate(input)).toMatchObject({
    model: "legacy",
  });
  userChoice = "chosen-gateway-model";
  await expect(legacyImageContext("owner").generate(input)).rejects.toThrow(
    "image_unavailable",
  );
  expect(calls).toBe(1);
});
test("failed preference lookup and explicit quality never induce legacy spend", async () => {
  unavailable = true;
  await expect(legacyImageContext("owner").generate(input)).rejects.toThrow();
  unavailable = false;
  await expect(
    legacyImageContext("owner").generate({ ...input, quality: "high" }),
  ).rejects.toThrow("image_unavailable");
  expect(calls).toBe(0);
});
