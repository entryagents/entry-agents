import { beforeEach, expect, mock, test } from "bun:test";
import {
  safeImageModelPolicy,
  type ImageModelPolicy,
} from "@/lib/media/image-model-policy";
import type { GatewayImageModel } from "@/lib/media/image-catalog";
let userId: string | undefined;
let admin = false;
let revision = 0;
let policy = safeImageModelPolicy();
let catalogDown = false;
let catalog: GatewayImageModel[] = [];
let writes: Array<{
  policy: ImageModelPolicy;
  expected: number;
  owner: string;
}> = [];
let loseRace = false;
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => (userId ? { user: { id: userId } } : null),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@/lib/media/image-model-policy-store", () => ({
  readImageModelPolicy: async () => ({
    revision,
    policy: structuredClone(policy),
  }),
  writeImageModelPolicy: async (
    next: ImageModelPolicy,
    expected: number,
    owner: string,
  ) => {
    if (loseRace || expected !== revision) return null;
    writes.push({ policy: next, expected, owner });
    policy = next;
    return ++revision;
  },
}));
mock.module("@/lib/media/image-catalog-server", () => ({
  fetchEligibleImageModels: async () => {
    if (catalogDown) throw new Error("fixture-secret");
    return catalog;
  },
}));
const { getAdminImageModelSettings, setAdminImageModelPolicy } =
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
  revision = 0;
  policy = safeImageModelPolicy();
  catalogDown = false;
  catalog = [sample];
  writes = [];
  loseRace = false;
});
test("non-admin cannot read or change policy", async () => {
  await expect(getAdminImageModelSettings()).rejects.toThrow("Forbidden");
  userId = "user";
  await expect(setAdminImageModelPolicy(policy, 0)).rejects.toThrow(
    "Forbidden",
  );
  expect(writes).toEqual([]);
});
test("admin adds only valid gateway image models and cannot override stale revision", async () => {
  userId = "admin";
  admin = true;
  expect(await getAdminImageModelSettings()).toMatchObject({
    revision: 0,
    policy: safeImageModelPolicy(),
    runtimeEnabled: false,
    models: [sample],
  });
  const invalid = {
    ...policy,
    enabledModelIds: ["language-model"],
    defaultModelId: "language-model",
  };
  await expect(setAdminImageModelPolicy(invalid, 0)).rejects.toThrow(
    "verified per-image prices",
  );
  const next = {
    ...policy,
    enabledModelIds: [sample.id],
    defaultModelId: sample.id,
  };
  next.tiers = {
    ...next.tiers,
    builder: {
      enabled: true,
      allowedModelIds: [sample.id],
      defaultModelId: null,
    },
  };
  expect(await setAdminImageModelPolicy(next, 0)).toEqual({ revision: 1 });
  await expect(setAdminImageModelPolicy(next, 0)).rejects.toThrow("changed");
  loseRace = true;
  await expect(
    setAdminImageModelPolicy({ ...next, enabled: false }, 1),
  ).rejects.toThrow("changed");
  expect(writes).toHaveLength(1);
});
test("catalog outage permits restrictive changes and never echoes private error", async () => {
  userId = "admin";
  admin = true;
  policy = { ...safeImageModelPolicy(sample.id), enabled: true };
  policy.tiers.builder = {
    enabled: true,
    allowedModelIds: [sample.id],
    defaultModelId: null,
  };
  revision = 4;
  catalogDown = true;
  expect(await getAdminImageModelSettings()).toMatchObject({
    revision: 4,
    catalogAvailable: false,
    models: [],
  });
  const broaden = {
    ...policy,
    tiers: {
      ...policy.tiers,
      free: {
        enabled: true,
        allowedModelIds: [sample.id],
        defaultModelId: null,
      },
    },
  };
  await expect(setAdminImageModelPolicy(broaden, 4)).rejects.toThrow(
    "Image model catalog unavailable.",
  );
  const restricted = { ...policy, enabled: false, defaultModelId: null };
  expect(await setAdminImageModelPolicy(restricted, 4)).toEqual({
    revision: 5,
  });
  expect(writes[0]?.owner).toBe("admin");
});
