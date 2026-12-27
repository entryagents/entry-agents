import { describe, expect, mock, test } from "bun:test";
mock.module("server-only", () => ({}));
let sessionRecord: Record<string, unknown> = {
  id: "session",
  userId: "owner",
  kind: "pr_review",
  readOnlyGithub: true,
  status: "archived",
};
const unarchiveBoxdSession = mock(
  async (_id: string, patch: Record<string, unknown>) =>
    ({
      ...sessionRecord,
      ...patch,
    }) as Record<string, unknown> | undefined,
);
const updateSession = mock(
  async (_id: string, patch: Record<string, unknown>) => ({
    ...sessionRecord,
    ...patch,
  }),
);
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "owner" } }),
}));
const deleteSession = mock(async () => true);
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => sessionRecord,
  updateSession,
  unarchiveBoxdSession,
  deleteSession,
}));
mock.module("@/lib/db/projects", () => ({ getProjectById: async () => null }));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => false }));
const archiveSession = mock(
  async (_id: string, options: { update: Record<string, unknown> }) => ({
    session: { ...sessionRecord, ...options.update },
  }),
);
mock.module("@/lib/sandbox/archive-session", () => ({ archiveSession }));
const { PATCH, DELETE } = await import("./route");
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
  test("unarchive retains the Boxd disk even if archive never completed and no backup pointer exists", async () => {
    sessionRecord = {
      ...sessionRecord,
      kind: "interactive",
      readOnlyGithub: false,
      status: "archived",
      lifecycleState: "archived",
      sandboxState: {
        type: "boxd",
        machineId: "vm-retained",
        machineName: "entry-test",
      },
      snapshotUrl: null,
      updatedAt: new Date(Date.now() - 120_000),
    };
    const response = await patch({ status: "running" });
    expect(response.status).toBe(200);
    expect(unarchiveBoxdSession).toHaveBeenCalledWith("session", {
      status: "running",
      lifecycleState: null,
      lifecycleError: null,
    });
    expect((await response.json()).session.sandboxState.machineId).toBe(
      "vm-retained",
    );
  });

  test("unarchive cannot overwrite a cleanup claim even when archive is older than grace or backup already exists", async () => {
    unarchiveBoxdSession.mockClear();
    sessionRecord = {
      ...sessionRecord,
      status: "archived",
      lifecycleState: "hibernating",
      lifecycleRunId: "verified-cleanup:1:abc",
      snapshotUrl: "r2:verified/archive.tar.gz",
    };
    expect((await patch({ status: "running" })).status).toBe(409);
    expect(unarchiveBoxdSession).not.toHaveBeenCalled();
  });

  test("unarchive lost compare-and-set returns retry conflict instead of clearing handle", async () => {
    sessionRecord = {
      ...sessionRecord,
      lifecycleState: "archived",
      lifecycleRunId: null,
    };
    unarchiveBoxdSession.mockImplementationOnce(async () => undefined);
    expect((await patch({ status: "running" })).status).toBe(409);
  });

  test.each(
    [
      {
        type: "modal",
        sandboxId: "retained-modal-id",
        expiresAt: Date.now() + 600_000,
      },
      {
        type: "modal",
        volumeName: "retained-volume",
        expiresAt: Date.now() + 600_000,
      },
      {
        type: "novita",
        sandboxId: "retained-novita-id",
        expiresAt: Date.now() + 600_000,
      },
    ].flatMap((state) =>
      [null, "verified-snapshot"].flatMap((snapshotUrl) =>
        [1_000, 60_000].map((ageMs) => ({ state, snapshotUrl, ageMs })),
      ),
    ),
  )(
    "retired unarchive preserves handle across archive grace and backup cases (%o)",
    async ({ state, snapshotUrl, ageMs }) => {
      updateSession.mockClear();
      sessionRecord = {
        id: "session",
        userId: "owner",
        kind: "interactive",
        status: "archived",
        lifecycleState: "archived",
        sandboxState: state,
        snapshotUrl,
        updatedAt: new Date(Date.now() - ageMs),
      };
      const response = await patch({ status: "running" });
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload.session.sandboxState).toEqual(state);
      expect(payload.session.snapshotUrl).toBe(snapshotUrl);
      expect(payload.session.lifecycleError).toContain(
        "original workspace reference was retained",
      );
      expect(updateSession.mock.calls[0]?.[1]).not.toHaveProperty(
        "sandboxState",
      );
      expect(updateSession.mock.calls[0]?.[1]).not.toHaveProperty(
        "snapshotUrl",
      );
    },
  );

  test("delete refuses to drop the durable reference when the database reports a retained or provisioning machine", async () => {
    sessionRecord = {
      ...sessionRecord,
      sandboxState: { type: "boxd", machineId: "retained-boxd" },
    };
    deleteSession.mockImplementationOnce(async () => false);
    const res = await DELETE(
      new Request("http://localhost/api/sessions/session", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ sessionId: "session" }) },
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("Archive it instead");
  });

  test("retired volume deletion reports a typed recovery conflict without removing the reference", async () => {
    sessionRecord = {
      ...sessionRecord,
      kind: "interactive",
      readOnlyGithub: false,
      status: "archived",
      sandboxState: { type: "modal", volumeName: "retired-volume" },
    };
    deleteSession.mockImplementationOnce(async () => false);
    const res = await DELETE(
      new Request("http://localhost/api/sessions/session", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ sessionId: "session" }) },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: "RETAINED_LEGACY_WORKSPACE",
      error: expect.stringContaining("verified recovery or cleanup"),
    });
    expect(sessionRecord.sandboxState).toEqual({
      type: "modal",
      volumeName: "retired-volume",
    });
  });

  test("ordinary deletion succeeds after the database confirms safe row removal", async () => {
    sessionRecord = { ...sessionRecord, sandboxState: null };
    const res = await DELETE(
      new Request("http://localhost/api/sessions/session", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ sessionId: "session" }) },
    );
    expect(res.status).toBe(200);
  });

  test("user can still explicitly archive their interactive PR workspace", async () => {
    sessionRecord = {
      ...sessionRecord,
      kind: "interactive",
      readOnlyGithub: false,
      status: "running",
      prStatus: "merged",
    };
    const response = await patch({ status: "archived" });
    expect(response.status).toBe(200);
    expect(archiveSession).toHaveBeenCalledWith("session", {
      currentSession: sessionRecord,
      update: { status: "archived" },
      logPrefix: "[Sessions]",
    });
    expect((await response.json()).session.status).toBe("archived");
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
