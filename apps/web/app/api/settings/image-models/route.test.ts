import { beforeEach, expect, mock, test } from "bun:test";
import type { UserImageModelSettings } from "@/lib/media/image-user-access";
const model = {
  id: "image-a",
  name: "Fixture",
  provider: "fixture",
  costMicros: 24720,
  sizes: ["1024x1024"],
  defaultSize: "1024x1024",
};
let userId: string | undefined;
let value: UserImageModelSettings;
let writes: Array<{ userId: string; modelId: string | null }>;
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => (userId ? { user: { id: userId } } : null),
}));
mock.module("@/lib/media/image-user-access", () => ({
  resolveUserImageModelSettings: async () => value,
}));
mock.module("@/lib/media/image-model-policy-store", () => ({
  writePreferredImageModelId: async (
    userId: string,
    modelId: string | null,
  ) => {
    writes.push({ userId, modelId });
  },
}));
const { GET, PATCH } = await import("./route");
const patch = (body: unknown) =>
  PATCH(
    new Request("https://entry.fixture.invalid/api/settings/image-models", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
beforeEach(() => {
  userId = undefined;
  writes = [];
  value = {
    tier: "builder",
    configured: true,
    eligibleModels: [model],
    defaultModelId: model.id,
    preferredModelId: null,
    resolvedModelId: model.id,
    selection: "default",
    reason: null,
    runtimeEnabled: false,
    catalogAvailable: true,
  };
});
test("auth required and plan-scoped response is private", async () => {
  expect((await GET()).status).toBe(401);
  expect((await patch({ modelId: model.id })).status).toBe(401);
  userId = "owner";
  const result = await GET();
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(await result.json()).toMatchObject({
    eligibleModels: [model],
    runtimeEnabled: false,
  });
});
test("valid explicit choice writes only authenticated owner, never accepts language or withheld model", async () => {
  userId = "owner";
  value.runtimeEnabled = true;
  expect((await patch({ modelId: "text-model" })).status).toBe(403);
  expect((await patch({ modelId: 42 })).status).toBe(400);
  expect((await patch({})).status).toBe(400);
  expect((await patch({ modelId: model.id, userId: "other" })).status).toBe(
    200,
  );
  expect(writes).toEqual([{ userId: "owner", modelId: model.id }]);
});
test("unavailable catalog or tier cannot introduce a selection; clearing remains available", async () => {
  userId = "owner";
  value = {
    ...value,
    runtimeEnabled: true,
    catalogAvailable: false,
    eligibleModels: [],
  };
  expect((await patch({ modelId: model.id })).status).toBe(503);
  expect((await patch({ modelId: null })).status).toBe(200);
  value = {
    ...value,
    catalogAvailable: true,
    eligibleModels: [],
    configured: false,
    reason: "tier-disabled",
  };
  expect((await patch({ modelId: model.id })).status).toBe(403);
  expect(writes).toEqual([{ userId: "owner", modelId: null }]);
});

test("paused gateway cannot save a preference that would displace working legacy generation", async () => {
  userId = "owner";
  expect((await patch({ modelId: model.id })).status).toBe(503);
  expect(writes).toEqual([]);
  expect((await patch({ modelId: null })).status).toBe(200);
  expect(writes).toEqual([{ userId: "owner", modelId: null }]);
});
