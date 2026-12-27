import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

mock.module("server-only", () => ({}));
mock.module("workflow", () => ({
  fetch: () => {
    throw new Error("unexpected workflow fetch");
  },
}));
mock.module("./model-availability", () => ({
  filterDisabledModels: (models: unknown[]) => models,
}));
mock.module("./models", () => ({
  selectLatestGatewayModelId: () => undefined,
}));

const {
  fetchModelCostCatalog,
  fetchImageGatewayModels,
  fetchAvailableLanguageModels,
  __resetGatewayModelsCacheForTests,
} = await import("./models-with-context");
const originalFetch = globalThis.fetch;
const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
const originalBase = process.env.GATEWAY_BASE_URL;
const originalKey = process.env.GATEWAY_API_KEY;

beforeEach(() => {
  __resetGatewayModelsCacheForTests();
  process.env.GATEWAY_BASE_URL = "https://catalog.test/v1";
  process.env.GATEWAY_API_KEY = "test-only";
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalBase === undefined) delete process.env.GATEWAY_BASE_URL;
  else process.env.GATEWAY_BASE_URL = originalBase;
  if (originalKey === undefined) delete process.env.GATEWAY_API_KEY;
  else process.env.GATEWAY_API_KEY = originalKey;
  mock.restore();
  __resetGatewayModelsCacheForTests();
});

function stall(signal: AbortSignal | null | undefined): Promise<never> {
  if (!signal) return Promise.reject(new Error("No catalog deadline"));
  return new Promise((_resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

describe("gateway catalog deadline", () => {
  for (const stage of ["headers", "body"] as const) {
    test(`bounds stalled ${stage} and clears the rejected shared cache`, async () => {
      const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
        originalTimeout(10),
      );
      let requests = 0;
      globalThis.fetch = mock(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          requests++;
          if (requests > 1)
            return Response.json({
              data: [{ id: "test-model", modelType: "language" }],
            });
          if (stage === "headers") return stall(init?.signal);
          const response = new Response();
          response.json = () => stall(init?.signal);
          return response;
        },
      ) as unknown as typeof fetch;
      await expect(fetchModelCostCatalog()).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(await fetchModelCostCatalog()).toMatchObject([
        { id: "test-model" },
      ]);
      expect(requests).toBe(2);
    });
  }
});

test("image catalog is isolated from language picker and cost catalog; malformed optional image fields do not poison healthy chat models", async () => {
  const { parseGatewayImageCatalog } = await import("./media/image-catalog");
  const rawImage = {
    id: "fixture-image",
    name: "Fixture",
    modelType: "image",
    protocols: ["openai-images"],
    cost: { image: 0.02472 },
    image_sizes: ["1024x1024"],
    image_default_size: "1024x1024",
    image_quality: "low",
  };
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        data: [
          {
            id: "language-fixture",
            modelType: "language",
            protocols: ["openai-chat"],
            cost: { input: 1, output: 2 },
          },
          rawImage,
          { ...rawImage, id: "contradictory", modelType: "language" },
          { ...rawImage, id: "missing-discriminator", modelType: undefined },
          {
            ...rawImage,
            id: "mixed-protocol",
            protocols: ["openai-images", "openai-chat"],
          },
          {
            ...rawImage,
            id: "image-language-protocol",
            protocols: ["openai-chat"],
          },
          {
            ...rawImage,
            id: "malformed-image",
            cost: { image: "unknown" },
            image_sizes: 3,
          },
          { ...rawImage, id: "ambiguous-image" },
          {
            id: "ambiguous-image",
            modelType: "language",
            protocols: ["openai-chat"],
          },
        ],
      }),
    { preconnect: () => {} },
  );
  expect(await fetchModelCostCatalog()).toMatchObject([
    { id: "language-fixture" },
  ]);
  expect((await fetchAvailableLanguageModels()).map((m) => m.id)).toEqual([
    "language-fixture",
  ]);
  expect(
    parseGatewayImageCatalog(await fetchImageGatewayModels()),
  ).toMatchObject([{ id: "fixture-image", costMicros: 24720, quality: "low" }]);
});
