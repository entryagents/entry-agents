import { beforeEach, expect, mock, test } from "bun:test";
let session: { user: { id: string } } | null = { user: { id: "owner" } };
const setConsent = mock(
  async (id: string, _enabled: boolean) => id === "owner",
);
const getStatus = mock(async (id: string) =>
  id === "owner" ? { enabled: false, available: true } : null,
);
const exportPage = mock(async (id: string, page: number) =>
  id === "owner" ? { page, records: [] } : null,
);
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => session,
}));
mock.module("@/lib/auth/host-config", () => ({
  getAuthBaseURLFallback: () => "https://entry.fixture.invalid",
}));
mock.module("@/lib/model-routing/snap-runtime-config", () => ({
  SNAP_TRAINING_CONSENT: "atlas-own-native-decisions-v1",
}));
mock.module("@/lib/model-routing/snap-training-store", () => ({
  getOwnSnapTrainingStatus: getStatus,
  setOwnSnapTrainingConsent: setConsent,
  exportOwnSnapTrainingPage: exportPage,
}));
const { GET, PATCH } = await import("./route");
const url = "https://entry.fixture.invalid/api/settings/snap-training";
function req(body: unknown, origin = "https://entry.fixture.invalid") {
  return new Request(url, {
    method: "PATCH",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  session = { user: { id: "owner" } };
  setConsent.mockClear();
  getStatus.mockClear();
  exportPage.mockClear();
});
test("exact separate own training consent and bounded export", async () => {
  const r = await GET(new Request(url));
  expect(r.headers.get("cache-control")).toBe("private, no-store");
  expect(await r.json()).toMatchObject({
    accountId: "owner",
    revision: "atlas-own-native-decisions-v1",
    enabled: false,
  });
  expect(
    (await PATCH(req({ trainingConsent: "atlas-own-native-decisions-v1" })))
      .status,
  ).toBe(200);
  expect(setConsent).toHaveBeenCalledWith("owner", true);
  expect((await PATCH(req({ trainingConsent: "disabled" }))).status).toBe(200);
  expect(setConsent).toHaveBeenCalledWith("owner", false);
  expect((await GET(new Request(url + "?export=1&page=3"))).status).toBe(200);
  expect(exportPage).toHaveBeenCalledWith("owner", 3);
  expect((await GET(new Request(url + "?export=1&page=10"))).status).toBe(400);
});
test("no unauthenticated, other account, foreign origin, arbitrary owner or operational consent", async () => {
  session = null;
  expect((await GET(new Request(url))).status).toBe(401);
  expect((await PATCH(req({ trainingConsent: "disabled" }))).status).toBe(401);
  session = { user: { id: "other" } };
  expect((await GET(new Request(url))).status).toBe(404);
  expect((await GET(new Request(url + "?export=1&user=owner"))).status).toBe(
    404,
  );
  expect(exportPage).toHaveBeenCalledWith("other", 0);
  session = { user: { id: "owner" } };
  expect(
    (
      await PATCH(
        req({ trainingConsent: "disabled" }, "https://elsewhere.invalid"),
      )
    ).status,
  ).toBe(403);
  for (const body of [
    { consent: "coarse-state-shadow-v1" },
    { trainingConsent: "disabled", userId: "other" },
    { trainingConsent: "x".repeat(2048) },
  ])
    expect((await PATCH(req(body))).status).toBe(400);
  expect(setConsent).not.toHaveBeenCalled();
});
