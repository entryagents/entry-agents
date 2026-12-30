import { expect, test } from "bun:test";
import {
  canShowSnapPilotAutoPreview,
  snapPilotRevocationKey,
  shouldDeferAutoModelHealing,
} from "./snap-pilot-ui";
test("pilot selector requires the current admin identity, interactive context and global Auto off", () => {
  const allowed = {
    interactive: true,
    globalAutoEnabled: false,
    accountId: "owner",
    previewAccountId: "owner",
    admin: true,
  };
  expect(canShowSnapPilotAutoPreview(allowed)).toBe(true);
  for (const patch of [
    { globalAutoEnabled: true },
    { interactive: false },
    { admin: false },
    { accountId: "other" },
    { previewAccountId: null },
    { accountId: null, admin: false },
    { loading: true },
    { failed: true },
  ])
    expect(canShowSnapPilotAutoPreview({ ...allowed, ...patch })).toBe(false);
});
test("hydrate a saved Auto only before fresh catalog/auth or while exact owned pilot is eligible; revoke heals", () => {
  const allowed = {
    modelId: "auto",
    catalogResolving: false,
    authLoading: false,
    interactive: true,
    admin: true,
    accountId: "owner",
    sessionOwnerId: "owner",
    previewAccountId: "owner",
  };
  expect(shouldDeferAutoModelHealing(allowed)).toBe(true);
  expect(
    shouldDeferAutoModelHealing({
      ...allowed,
      catalogResolving: true,
      previewAccountId: null,
    }),
  ).toBe(true);
  expect(
    shouldDeferAutoModelHealing({
      ...allowed,
      authLoading: true,
      accountId: null,
    }),
  ).toBe(true);
  for (const patch of [
    { catalogFailed: true, catalogResolving: true },
    { authFailed: true, authLoading: true },
    { accountId: null, admin: false },
    { previewAccountId: null },
    { previewAccountId: "other" },
    { accountId: "other" },
    { sessionOwnerId: "other" },
    { admin: false },
    { interactive: false },
    { modelId: "removed-model" },
  ])
    expect(shouldDeferAutoModelHealing({ ...allowed, ...patch })).toBe(false);
});

test("local revocation is account-bound and anonymous state has no cache key", () => {
  expect(snapPilotRevocationKey("owner")).toEqual([
    "entry:local:snap-pilot-revocation",
    "owner",
  ]);
  expect(snapPilotRevocationKey("other")).not.toEqual(
    snapPilotRevocationKey("owner"),
  );
  expect(snapPilotRevocationKey(null)).toBeNull();
  expect(snapPilotRevocationKey(undefined)).toBeNull();
});
