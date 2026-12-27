import { beforeEach, expect, mock, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL } from "drizzle-orm";

mock.module("server-only", () => ({}));

type Row = Record<string, unknown>;
let claim: Row | undefined;
let review: Row | undefined;
let chat: Row | undefined;
let session: Row | undefined;
let writes: {
  table: string;
  patch: Row;
  condition: string;
  params: unknown[];
}[];
let failAt: string | undefined;
let committed: boolean;
let existingFilter: SQL | undefined;
let selectCondition: { sql: string; params: unknown[] };
const dialect = new PgDialect();

mock.module("@/lib/db/client", () => ({
  db: {
    query: {
      prReviewRuns: {
        findFirst: async (query: { where: SQL }) => {
          existingFilter = query.where;
          return undefined;
        },
      },
    },
    transaction: async (fn: (tx: unknown) => Promise<boolean>) => {
      const tx = {
        select: () => ({
          from: () => ({
            where: (condition: SQL) => ({
              for: async (lock: string) => {
                expect(lock).toBe("update");
                selectCondition = dialect.sqlToQuery(condition);
                return claim ? [claim] : [];
              },
            }),
          }),
        }),
        update: (table: Parameters<typeof getTableName>[0]) => ({
          set: (patch: Row) => ({
            where: (condition: SQL) => ({
              returning: async () => {
                const name = getTableName(table);
                const query = dialect.sqlToQuery(condition);
                writes.push({
                  table: name,
                  patch,
                  condition: query.sql,
                  params: query.params,
                });
                if (failAt === name) return [];
                if (name === "pr_review_runs") return review ? [review] : [];
                if (name === "chats") return chat ? [chat] : [];
                if (name === "sessions") return session ? [session] : [];
                return claim ? [{ ...claim, state: "pending" }] : [];
              },
            }),
          }),
        }),
      };
      const result = await fn(tx);
      committed = true;
      return result;
    },
  },
}));

const { requeueUnstartedAutomaticReview } =
  await import("./automatic-review-requests");
const { findExistingPrReviewRunForSha } = await import("./automations");
const {
  AUTOMATIC_REVIEW_BILLING_RETRY_REASON,
  AUTOMATIC_REVIEW_STALE_RETRY_REASON,
} = await import("@/lib/review/automatic-request");

beforeEach(() => {
  claim = { id: "receipt1", userId: "owner1", reviewRunId: "review1" };
  review = {
    id: "review1",
    userId: "owner1",
    chatId: "chat1",
    sessionId: "session1",
  };
  chat = { id: "chat1" };
  session = { id: "session1" };
  writes = [];
  failAt = undefined;
  committed = false;
  existingFilter = undefined;
  selectCondition = { sql: "", params: [] };
});

test("atomic prestart release preserves staged history and rotates the exact owner claim", async () => {
  expect(
    await requeueUnstartedAutomaticReview("receipt1", "claim1"),
  ).toMatchObject({ state: "pending" });
  expect(committed).toBe(true);
  expect(selectCondition.params).toEqual(["receipt1", "claimed", "claim1"]);
  expect(writes.map((write) => write.table)).toEqual([
    "pr_review_runs",
    "chats",
    "sessions",
    "automatic_pr_review_requests",
  ]);
  expect(writes[0]?.patch).toMatchObject({
    status: "failed",
    errorMessage: AUTOMATIC_REVIEW_BILLING_RETRY_REASON,
  });
  expect(writes[0]?.params).toContain("owner1");
  expect(writes[0]?.params).toContain("queued");
  expect(writes[0]?.condition).toContain('"workflow_run_id" is null');
  expect(writes[1]?.condition).toContain('"active_stream_id" is null');
  expect(writes[1]?.params).toContain("chat1");
  expect(writes[2]?.params).toContain("owner1");
  expect(writes[2]?.params).toContain("pr_review");
  expect(writes[3]?.params).toEqual(["receipt1", "claimed", "claim1"]);
  expect(writes[3]?.patch).toMatchObject({
    state: "pending",
    claimToken: null,
    hookToken: null,
    reviewRunId: null,
  });
});

test("a claim without staged artifacts is directly released", async () => {
  claim = { id: "receipt1", userId: "owner1", reviewRunId: null };
  expect(
    await requeueUnstartedAutomaticReview("receipt1", "claim1"),
  ).toMatchObject({ state: "pending" });
  expect(writes).toHaveLength(1);
  expect(writes[0]?.table).toBe("automatic_pr_review_requests");
});

test("starting or stale claim cannot release or mutate any artifacts", async () => {
  claim = undefined; // exact state/token SELECT rejected
  expect(await requeueUnstartedAutomaticReview("receipt1", "stale")).toBeNull();
  expect(selectCondition.params).toEqual(["receipt1", "claimed", "stale"]);
  expect(writes).toHaveLength(0);
});

test.each([
  "pr_review_runs",
  "chats",
  "sessions",
  "automatic_pr_review_requests",
])(
  "ownership failure at %s rolls back entire atomic release",
  async (table) => {
    failAt = table;
    await expect(
      requeueUnstartedAutomaticReview("receipt1", "claim1"),
    ).rejects.toThrow();
    expect(committed).toBe(false);
    expect(writes.at(-1)?.table).toBe(table);
  },
);

test("duplicate detection excludes only the exact unpaid retry marker, never an ordinary failed automatic run", async () => {
  await findExistingPrReviewRunForSha({
    userId: "owner1",
    repoOwner: "owner",
    repoName: "repo",
    prNumber: 42,
    headSha: "a".repeat(40),
  });
  if (!existingFilter) throw new Error("Missing scope filter");
  const query = dialect.sqlToQuery(existingFilter);
  expect(query.sql).toContain("IS DISTINCT FROM");
  expect(query.params).toContain(AUTOMATIC_REVIEW_BILLING_RETRY_REASON);
  expect(query.params).toContain(AUTOMATIC_REVIEW_STALE_RETRY_REASON);
  expect(query.params).toContain("pr_opened");
  expect(query.params).toContain("pr_synchronize");
  expect(query.params).toContain("failed");
  expect(query.params).toContain("owner1");
});

test("stale recovery exact timestamp is included in both locked read and final CAS", async () => {
  const cutoff = new Date("2026-12-26T12:00:00Z");
  expect(
    await requeueUnstartedAutomaticReview("receipt1", "claim1", cutoff),
  ).toMatchObject({ state: "pending" });
  expect(selectCondition.sql).toContain('"updated_at" <');
  expect(selectCondition.params).toContain(cutoff.toISOString());
  expect(writes[0]?.patch.errorMessage).toBe(
    AUTOMATIC_REVIEW_STALE_RETRY_REASON,
  );
  expect(writes.at(-1)?.condition).toContain('"updated_at" <');
  expect(writes.at(-1)?.params).toContain(cutoff.toISOString());
});
