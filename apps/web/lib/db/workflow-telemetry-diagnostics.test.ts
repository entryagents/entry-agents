import { expect, mock, test } from "bun:test";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";

const dialect = new PgDialect();
let diagnosticsWhere: ReturnType<PgDialect["sqlToQuery"]> | undefined;
const date = new Date("2026-12-26T11:00:00Z");
const run = {
  id: "wrun_current",
  chatId: "chat-owner",
  sessionId: "session-owner",
  userId: "user-owner",
  modelId: "fixture",
  status: "completed",
  startedAt: date,
  finishedAt: date,
  totalDurationMs: 1,
  errorMessage: null,
  createdAt: date,
};
mock.module("./client", () => ({
  db: {
    select: () => ({
      from: (table: PgTable) => ({
        where: (clause: SQL) => {
          const name = getTableName(table);
          if (name === "chat_diagnostic_events")
            diagnosticsWhere = dialect.sqlToQuery(clause);
          const rows =
            name === "workflow_runs"
              ? [run]
              : name === "chat_diagnostic_events"
                ? [
                    {
                      id: "fixture-event",
                      eventType: "stream-divergence",
                      detailsJson: {
                        reason: "dead-socket",
                        lastChunkAgeMs: 20_000,
                        message: "fake private payload",
                        nested: { secret: "not for display" },
                      },
                      createdAt: date,
                    },
                  ]
                : [];
          return Object.assign(Promise.resolve(rows), {
            orderBy: () =>
              Object.assign(Promise.resolve(rows), { limit: async () => rows }),
            limit: async () => rows,
          });
        },
      }),
    }),
  },
}));
const { getWorkflowRunLifecycle } = await import("./workflow-telemetry");

test("workflow admin diagnostics scope exact chat/session/owner and omit arbitrary legacy detail keys", async () => {
  const result = await getWorkflowRunLifecycle("wrun_current");
  expect(diagnosticsWhere?.params).toEqual([
    "chat-owner",
    "session-owner",
    "user-owner",
  ]);
  expect(diagnosticsWhere?.sql).not.toContain(" or ");
  expect(diagnosticsWhere?.sql).toContain('"chat_diagnostic_events"."chat_id"');
  expect(result?.diagnosticEvents).toEqual([
    {
      id: "fixture-event",
      eventType: "stream-divergence",
      details: { reason: "dead-socket", lastChunkAgeMs: 20_000 },
      createdAt: date.toISOString(),
    },
  ]);
  expect(JSON.stringify(result?.diagnosticEvents)).not.toContain(
    "fake private payload",
  );
});
