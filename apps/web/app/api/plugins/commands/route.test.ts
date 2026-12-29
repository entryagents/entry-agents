import { beforeEach, expect, mock, test } from "bun:test";

let verifiedViewer: string | null;
const lookup = mock(async (userId: string) => [{ name: userId + "-fixture" }]);
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () =>
    verifiedViewer ? { user: { id: verifiedViewer } } : null,
}));
mock.module("@/lib/db/plugins", () => ({
  getEnabledPluginSlashCommands: lookup,
}));
const { GET } = await import("./route");
beforeEach(() => {
  lookup.mockClear();
  verifiedViewer = null;
});

test("no identity means no plugin query or command receipt", async () => {
  const response = await GET();
  expect(response.status).toBe(401);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ error: "Not authenticated" });
  expect(lookup).not.toHaveBeenCalled();
});

test("plugin receipt binds the exact server-authorized account", async () => {
  for (const viewer of ["viewer-a", "viewer-b"]) {
    verifiedViewer = viewer;
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      userId: viewer,
      commands: [{ name: viewer + "-fixture" }],
    });
  }
  expect(lookup.mock.calls).toEqual([["viewer-a"], ["viewer-b"]]);
});
