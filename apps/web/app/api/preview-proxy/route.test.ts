import { afterEach, expect, mock, test } from "bun:test";

let authenticated = true;
const originalFetch = globalThis.fetch;
const blockedFetch = mock(async () => {
  throw new Error("Retired preview must never contact arbitrary upstream");
});
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () =>
    authenticated ? { user: { id: "fixture-user" } } : null,
}));
const { GET } = await import("./route");

afterEach(() => {
  authenticated = true;
  globalThis.fetch = originalFetch;
  blockedFetch.mockClear();
});

test("retired inspector is JSON-only and never fetches upstream", async () => {
  globalThis.fetch = blockedFetch as unknown as typeof fetch;
  const response = await GET();
  expect(response.status).toBe(410);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect((await response.json()).code).toBe("PREVIEW_PROXY_RETIRED");
  expect(blockedFetch).not.toHaveBeenCalled();
});

test("unauthenticated requests cannot access the legacy inspector", async () => {
  authenticated = false;
  globalThis.fetch = blockedFetch as unknown as typeof fetch;
  const response = await GET();
  expect(response.status).toBe(401);
  expect(blockedFetch).not.toHaveBeenCalled();
});
