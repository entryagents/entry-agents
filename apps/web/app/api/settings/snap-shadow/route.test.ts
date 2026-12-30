import { beforeEach, expect, mock, test } from "bun:test";
let authenticated: { user: { id: string } } | null = { user: { id: "owner" } };
let allowed = true;
let configuredOwner: string | null = "owner";
let enabledConsent = false;
let admin = true;
let budgetAvailable = true;
const setConsent = mock(async (_userId: string, enabled: boolean) => {
  if (allowed) enabledConsent = enabled;
  return allowed;
});
const getConsent = mock(
  async (userId: string) => userId === "owner" && enabledConsent,
);
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => admin }));
mock.module("@/lib/model-routing/snap-runtime-config", () => ({
  SNAP_PILOT_CONSENT: "coarse-state-shadow-v1",
  getSnapPilotConfig: () =>
    configuredOwner ? { ownerId: configuredOwner } : null,
}));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => authenticated,
}));
mock.module("@/lib/auth/host-config", () => ({
  getAuthBaseURLFallback: () => "https://entry.fixture.invalid",
}));
mock.module("@/lib/model-routing/snap-runtime-store", () => ({
  setSnapPilotConsent: setConsent,
  getSnapPilotConsent: getConsent,
  getSnapPilotPreviewAvailability: async (id: string) =>
    id === "owner" && enabledConsent && budgetAvailable,
}));
const { GET, PATCH } = await import("./route");
beforeEach(() => {
  authenticated = { user: { id: "owner" } };
  allowed = true;
  configuredOwner = "owner";
  enabledConsent = false;
  admin = true;
  budgetAvailable = true;
  setConsent.mockClear();
  getConsent.mockClear();
});
function request(
  body: unknown,
  origin = "https://entry.fixture.invalid",
  site = "same-origin",
) {
  return new Request("https://entry.fixture.invalid/api/settings/snap-shadow", {
    method: "PATCH",
    headers: {
      origin,
      "sec-fetch-site": site,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
test("only authenticated explicit same-origin revision grants or revokes own operational consent", async () => {
  const info = await GET();
  expect(info.headers.get("cache-control")).toBe("no-store");
  expect(await info.json()).toMatchObject({
    consentRevision: "coarse-state-shadow-v1",
    enabled: false,
    accountId: "owner",
    available: true,
    previewAvailable: false,
  });
  expect(getConsent).toHaveBeenCalledWith("owner");
  expect(
    (await PATCH(request({ consent: "coarse-state-shadow-v1" }))).status,
  ).toBe(200);
  expect(setConsent).toHaveBeenCalledWith("owner", true);
  expect(await (await GET()).json()).toMatchObject({
    enabled: true,
    previewAvailable: true,
  });
  budgetAvailable = false;
  expect(await (await GET()).json()).toMatchObject({
    enabled: true,
    previewAvailable: false,
  });
  configuredOwner = null;
  expect(await (await GET()).json()).toMatchObject({
    enabled: true,
    available: false,
    previewAvailable: false,
  });
  expect((await PATCH(request({ consent: "disabled" }))).status).toBe(200);
  expect(setConsent).toHaveBeenCalledWith("owner", false);
  expect((await GET()).status).toBe(404);
});
test("foreign/missing origin, malformed or oversized bodies and arbitrary owner cannot mutate consent", async () => {
  for (const origin of ["https://other.fixture.invalid", ""])
    expect(
      (await PATCH(request({ consent: "coarse-state-shadow-v1" }, origin)))
        .status,
    ).toBe(403);
  expect(
    (
      await PATCH(
        request(
          { consent: "disabled" },
          "https://entry.fixture.invalid",
          "cross-site",
        ),
      )
    ).status,
  ).toBe(403);
  for (const body of [
    { consent: true },
    { consent: "v0" },
    { consent: "disabled", userId: "other" },
    { consent: "x".repeat(2048) },
  ])
    expect((await PATCH(request(body))).status).toBe(400);
  expect(setConsent).not.toHaveBeenCalled();
});
test("admin eligibility enforced by store, unauthenticated users cannot read or write", async () => {
  allowed = false;
  expect(
    (await PATCH(request({ consent: "coarse-state-shadow-v1" }))).status,
  ).toBe(403);
  authenticated = null;
  expect((await GET()).status).toBe(401);
  expect((await PATCH(request({ consent: "disabled" }))).status).toBe(401);
  expect(setConsent).toHaveBeenCalledTimes(1);
});

test("unconfigured or unrelated admin does not receive pilot status or disclosure", async () => {
  configuredOwner = null;
  expect((await GET()).status).toBe(404);
  configuredOwner = "owner";
  authenticated = { user: { id: "other" } };
  const denied = await GET();
  expect(denied.status).toBe(404);
  expect(JSON.stringify(await denied.json())).not.toContain("pilot");
  expect((await PATCH(request({ consent: "disabled" }))).status).toBe(404);
  expect(setConsent).not.toHaveBeenCalled();
  authenticated = { user: { id: "owner" } };
  admin = false;
  expect((await GET()).status).toBe(404);
});
