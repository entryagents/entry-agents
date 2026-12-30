import { beforeEach, expect, mock, test } from "bun:test";
let authenticated: { user: { id: string } } | null = { user: { id: "owner" } };
let allowed = true;
const setConsent = mock(async (_userId: string, _enabled: boolean) => allowed);
const getConsent = mock(async (_userId: string) => false);
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => authenticated,
}));
mock.module("@/lib/auth/host-config", () => ({
  getAuthBaseURLFallback: () => "https://entry.fixture.invalid",
}));
mock.module("@/lib/model-routing/snap-runtime-store", () => ({
  setSnapPilotConsent: setConsent,
  getSnapPilotConsent: getConsent,
}));
const { GET, PATCH } = await import("./route");
beforeEach(() => {
  authenticated = { user: { id: "owner" } };
  allowed = true;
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
  });
  expect(getConsent).toHaveBeenCalledWith("owner");
  expect(
    (await PATCH(request({ consent: "coarse-state-shadow-v1" }))).status,
  ).toBe(200);
  expect(setConsent).toHaveBeenCalledWith("owner", true);
  expect((await PATCH(request({ consent: "disabled" }))).status).toBe(200);
  expect(setConsent).toHaveBeenCalledWith("owner", false);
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
