import { expect, mock, test, beforeEach } from "bun:test";
let user: string | null = null;
let owner = "owner";
let hasArtifact = true;
let reads = 0;
let artifactBytes: Uint8Array | null = new Uint8Array([1, 2, 3]);
mock.module("@/app/api/sessions/_lib/session-context", () => ({
  requireAuthenticatedUser: async () =>
    user
      ? { ok: true, userId: user }
      : { ok: false, response: new Response(null, { status: 401 }) },
  requireOwnedSessionChat: async () => ({
    ok: true,
    sessionRecord: { userId: owner },
    chat: { id: "chat" },
  }),
}));
mock.module("@/lib/media/image-dispatch-store", () => ({
  getOwnedSettledImageArtifact: async (id: string) =>
    id === "owner" && hasArtifact
      ? {
          sessionId: "session",
          chatId: "chat",
          pointer: { key: "fixture", sha256: "fixture", bytes: 3 },
        }
      : null,
}));
mock.module("@/lib/media/image-artifacts", () => ({
  readImageArtifact: async () => {
    reads++;
    return artifactBytes;
  },
}));
const { GET } = await import("./route");
const req = new Request(
  "https://entry.fixture.invalid/api/media/generated-images/test",
);
const ctx = { params: Promise.resolve({ id: "a".repeat(64) }) };
beforeEach(() => {
  user = null;
  owner = "owner";
  hasArtifact = true;
  reads = 0;
  artifactBytes = new Uint8Array([1, 2, 3]);
});
test("anonymous, foreign and missing artifacts never read R2", async () => {
  expect((await GET(req, ctx)).status).toBe(404);
  user = "foreign";
  expect((await GET(req, ctx)).status).toBe(404);
  user = "owner";
  owner = "foreign";
  expect((await GET(req, ctx)).status).toBe(404);
  owner = "owner";
  hasArtifact = false;
  expect((await GET(req, ctx)).status).toBe(404);
  expect(reads).toBe(0);
});
test("owner sees image bytes only, no cache or external URL", async () => {
  user = "owner";
  const response = await GET(req, ctx);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("location")).toBeNull();
  expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(
    Array.from(artifactBytes!),
  );
  expect(reads).toBe(1);
  artifactBytes = null;
  expect((await GET(req, ctx)).status).toBe(404);
});
