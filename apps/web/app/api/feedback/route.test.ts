import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type Table } from "drizzle-orm";
import { getWorkspaceRecoveryReportPreset } from "@/components/chat/workspace-recovery-policy";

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
    const preset = getWorkspaceRecoveryReportPreset(kind);
    expect((await post(preset)).status).toBe(200);
    expect(rows.at(-1)).toMatchObject({
      ...preset,
      category: "bug",
      sentiment: "neutral",
      userId: "fixture-owner",
      status: "new",
    });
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
