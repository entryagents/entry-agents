import { beforeEach, expect, mock, test } from "bun:test";
import type { GatewayImageModel } from "@/lib/media/image-catalog";
let userId: string | undefined;
let admin = false;
let defaultId: string | null = null;
let catalog: GatewayImageModel[] = [];
let catalogDown = false;
let writes: Array<{ modelId: string | null; owner: string }> = [];
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => (userId ? { user: { id: userId } } : null),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@/lib/db/platform-settings", () => ({
  getDefaultImageModelId: async () => defaultId,
  setDefaultImageModelId: async (modelId: string | null, owner: string) => {
    writes.push({ modelId, owner });
    defaultId = modelId;
  },
}));
mock.module("@/lib/media/image-catalog-server", () => ({
  fetchEligibleImageModels: async () => {
    if (catalogDown) throw new Error("fixture-outage");
    return catalog;
  },
}));
const { getAdminImageModelSettings, setAdminImageModel } =
  await import("./image-model-actions");
const sample: GatewayImageModel = {
  id: "image-variant",
  name: "Image",
  provider: "fixture",
  costMicros: 24720,
  sizes: ["1024x1024"],
  defaultSize: "1024x1024",
  quality: "low",
};
beforeEach(() => {
  userId = undefined;
  admin = false;
  defaultId = null;
  catalog = [sample];
  catalogDown = false;
  writes = [];
});
test("AI or an ordinary authenticated user cannot read/write default configuration", async () => {
  await expect(getAdminImageModelSettings()).rejects.toThrow("Forbidden");
  await expect(setAdminImageModel("image-variant")).rejects.toThrow(
    "Forbidden",
  );
  userId = "user";
  await expect(setAdminImageModel("image-variant")).rejects.toThrow(
    "Forbidden",
  );
  expect(writes).toEqual([]);
});
test("only eligible image models can be selected, clearing disables default", async () => {
  userId = "admin";
  admin = true;
  expect(await getAdminImageModelSettings()).toEqual({
    modelId: null,
    enabled: false,
    catalogAvailable: true,
    models: [sample],
  });
  await expect(setAdminImageModel("language-model")).rejects.toThrow(
    "verified per-image price",
  );
  await setAdminImageModel(sample.id);
  expect(await getAdminImageModelSettings()).toMatchObject({
    modelId: sample.id,
    enabled: false,
  });
  catalog = [];
  await expect(setAdminImageModel(sample.id)).rejects.toThrow(
    "verified per-image price",
  );
  await setAdminImageModel(null);
  expect(writes).toEqual([
    { modelId: sample.id, owner: "admin" },
    { modelId: null, owner: "admin" },
  ]);
});

test("gateway outage does not block disabling an existing default", async () => {
  userId = "admin";
  admin = true;
  defaultId = sample.id;
  catalogDown = true;
  expect(await getAdminImageModelSettings()).toMatchObject({
    modelId: sample.id,
    catalogAvailable: false,
    models: [],
  });
  await expect(setAdminImageModel(sample.id)).rejects.toThrow(
    "Image model catalog is unavailable.",
  );
  await setAdminImageModel(null);
  expect(writes).toEqual([{ owner: "admin", modelId: null }]);
});
