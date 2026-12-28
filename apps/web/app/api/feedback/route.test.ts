import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type Table } from "drizzle-orm";
import {
  getWorkspaceRecoveryReportPreset,
  safeWorkspaceRecoveryChatPath,
} from "@/components/chat/workspace-recovery-policy";

const rows: Record<string, unknown>[] = [];
let actor = "fixture-owner";
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({ user: { id: actor } }),
}));
mock.module("@/lib/db/client", () => ({
  db: {
    insert: (table: Table) => {
      expect(getTableName(table)).toBe("feedback");
      return {
        values: (row: Record<string, unknown>) => ({
          // Drizzle insert builders are deliberately lazy PromiseLike queries.
          // oxlint-disable-next-line unicorn/no-thenable
          then(resolve: () => void) {
            rows.push(row);
            resolve();
          },
          async onConflictDoNothing() {
            if (!rows.some((existing) => existing.id === row.id))
              rows.push(row);
          },
        }),
      };
    },
  },
}));
const { POST } = await import("./route");
const post = (body: object, key?: string) =>
  POST(
    new Request("https://fixture.invalid/api/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      },
      body: JSON.stringify(body),
    }),
  );
beforeEach(() => {
  rows.length = 0;
  actor = "fixture-owner";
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

test("feedback replay returns one receipt after an ambiguous delivery or concurrent submissions", async () => {
  const body = { message: "Synthetic feedback" };
  const key = "01234567-89ab-4cde-8fab-0123456789ab";
  const first = await post(body, key);
  expect(first.status).toBe(200);
  const receipt = await first.json();
  const retry = await post(body, key.toUpperCase());
  expect(await retry.json()).toEqual(receipt);
  const concurrent = await Promise.all([post(body, key), post(body, key)]);
  for (const result of concurrent) {
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(receipt);
  }
  expect(rows).toHaveLength(1);

  const edited = await post({ message: "Edited feedback" }, key);
  expect((await edited.json()).id).not.toBe(receipt.id);
  actor = "fixture-other";
  const other = await post(body, key);
  expect((await other.json()).id).not.toBe(receipt.id);
  expect(rows).toHaveLength(3);
  expect(rows.at(-1)?.userId).toBe("fixture-other");

  const newKey = "01234567-89ab-4cde-8fab-0123456789ac";
  expect((await post(body, newKey)).status).toBe(200);
  expect(rows).toHaveLength(4);
});

test("malformed replay keys fail closed; legacy requests remain independent", async () => {
  for (const key of ["", "invalid", "01234567-89ab-1cde-8fab-0123456789ab"]) {
    expect((await post({ message: "Synthetic" }, key)).status).toBe(400);
  }
  expect(rows).toHaveLength(0);
  expect((await post({ message: "Synthetic" })).status).toBe(200);
  expect((await post({ message: "Synthetic" })).status).toBe(200);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.id).not.toBe(rows[1]?.id);
});
