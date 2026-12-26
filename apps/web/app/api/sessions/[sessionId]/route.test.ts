import { describe, expect, mock, test } from "bun:test";
mock.module("server-only", () => ({}));
let sessionRecord = {
  id: "session",
  userId: "owner",
  kind: "pr_review",
  readOnlyGithub: true,
  status: "archived",
};
const updateSession = mock(
  async (_id: string, patch: Record<string, unknown>) => ({
    ...sessionRecord,
    ...patch,
  }),
);
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "owner" } }),
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => sessionRecord,
  updateSession,
  deleteSession: mock(async () => {}),
}));
mock.module("@/lib/db/projects", () => ({ getProjectById: async () => null }));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => false }));
mock.module("@/lib/sandbox/archive-session", () => ({
  archiveSession: mock(async () => ({ session: sessionRecord })),
}));
const { PATCH } = await import("./route");
function patch(body: Record<string, unknown>) {
  return PATCH(
    new Request("http://localhost/api/sessions/session", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ sessionId: "session" }) },
  );
}
describe("session policy fields", () => {
  test("cannot downgrade review session kind or read-only capability", async () => {
    expect(
      (await patch({ kind: "interactive", readOnlyGithub: false })).status,
    ).toBe(400);
    expect(updateSession).not.toHaveBeenCalled();
  });
  test("completed review cannot be unarchived into a coding workspace", async () => {
    expect((await patch({ status: "running" })).status).toBe(409);
    expect(updateSession).not.toHaveBeenCalled();
  });
  test("normal interactive session title updates continue", async () => {
    sessionRecord = {
      ...sessionRecord,
      kind: "interactive",
      readOnlyGithub: false,
      status: "running",
    };
    expect((await patch({ title: "Changed" })).status).toBe(200);
    expect(updateSession).toHaveBeenCalledWith("session", { title: "Changed" });
  });
});
