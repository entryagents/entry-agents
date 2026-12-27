import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type Table } from "drizzle-orm";
import {
  getWorkspaceRecoveryReportPreset,
  safeWorkspaceRecoveryChatPath,
} from "@/components/chat/workspace-recovery-policy";

const rows: Record<string, unknown>[] = [];
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: "fixture-owner" } }),
}));
mock.module("@/lib/db/client", () => ({
  db: {
    insert: (table: Table) => {
      expect(getTableName(table)).toBe("feedback");
      return {
        values: async (row: Record<string, unknown>) => {
          rows.push(row);
        },
      };
    },
  },
}));
const { POST } = await import("./route");
const post = (body: object) =>
  POST(
    new Request("https://fixture.invalid/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
beforeEach(() => {
  rows.length = 0;
});

test("recovery preset is accepted as existing neutral bug feedback, with only the authorized caller identity", async () => {
  for (const kind of ["setup-ended", "retired-provider"] as const) {
    const preset = getWorkspaceRecoveryReportPreset(
      kind,
      "/chats/fixtureChat0123456789",
    );
    expect((await post(preset)).status).toBe(200);
    expect(rows.at(-1)).toMatchObject({
      ...preset,
      category: "bug",
      sentiment: "neutral",
      userId: "fixture-owner",
      status: "new",
    });
    expect(preset.message).toEndWith("Chat: /chats/fixtureChat0123456789");
    expect(preset.message).not.toMatch(
      /wr(un|flow)_|sandboxId|machineId|sessionId|saved files/i,
    );
  }
  expect(rows).toHaveLength(2);
});

test("editable report values remain ordinary feedback; old sidebar defaults are unchanged", async () => {
  const edited = {
    category: "general",
    sentiment: "bad",
    title: "Fixture subject",
    message: "Fixture details",
  };
  expect((await post(edited)).status).toBe(200);
  expect(rows[0]).toMatchObject(edited);
  expect((await post({ message: "Ordinary feedback" })).status).toBe(200);
  expect(rows[1]).toMatchObject({
    category: "general",
    sentiment: "good",
    title: null,
    message: "Ordinary feedback",
  });
  expect((await post({ message: "   " })).status).toBe(400);
  expect(rows).toHaveLength(2);
});

test("recovery context allows only recognized opaque chat paths and never origin, query or fragment", () => {
  for (const path of [
    "/chats/fixtureChat0123456789",
    "/chats/4ea21dc4-72d3-4a66-a8da-5980faf1bc23",
    "/sessions/fixtureSession0123456789/chats/fixtureChat0123456789",
    `/sessions/${"a".repeat(64)}/chats/${"b".repeat(64)}`,
  ]) {
    expect(safeWorkspaceRecoveryChatPath(path)).toBe(path);
    expect(
      getWorkspaceRecoveryReportPreset("setup-ended", path).message,
    ).toEndWith(`Chat: ${path}`);
  }
  for (const path of [
    undefined,
    "",
    "/",
    "/settings/chat",
    "/share/fixtureChat0123456789",
    "/chats/short",
    "/chats/fixtureChat0123456789?token=private",
    "/chats/fixtureChat0123456789#private",
    "https://entry-agents.dev/chats/fixtureChat0123456789",
    "//chats/fixtureChat0123456789",
    "/chats/fixtureChat0123456789/extra",
    "/chats/fixture%2FChat0123456789",
    "/chats/fixtureChat0123456789\n",
    "/chats/fixtureChat0123456789/",
    `/chats/${"x".repeat(65)}`,
    "/sessions/short/chats/fixtureChat0123456789",
  ]) {
    expect(safeWorkspaceRecoveryChatPath(path)).toBeUndefined();
    expect(
      getWorkspaceRecoveryReportPreset("retired-provider", path).message,
    ).not.toContain("Chat:");
  }
});
