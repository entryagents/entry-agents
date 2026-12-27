import { beforeEach, expect, mock, test } from "bun:test";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  automaticRequestId,
  automaticScopeKey,
} from "@/lib/review/automatic-request";

mock.module("server-only", () => ({}));
type Row = Record<string, unknown>;
const dialect = new PgDialect();
let rows: Row[];
let artifacts: Row[];
let claims: Map<string, Row>;
let locks: Map<string, Promise<void>>;
let lockKeys: string[];
let activeQueries: { sql: string; params: unknown[] }[];
let joinQueries: { sql: string; params: unknown[] }[];
let failInsertTable: string | null;
let sequence: number;

mock.module("@/lib/db/client", () => ({
  db: {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      let release: (() => void) | undefined;
      const staged: Row[] = [];
      const stagedClaims: [string, Row][] = [];
      const tx = {
        execute: async (statement: SQL) => {
          const query = dialect.sqlToQuery(statement);
          expect(query.sql).toContain(
            "pg_advisory_xact_lock(hashtextextended(",
          );
          const key = String(query.params[0]);
          lockKeys.push(key);
          const previous = locks.get(key) ?? Promise.resolve();
          const tail = new Promise<void>((resolve) => {
            release = resolve;
          });
          locks.set(key, tail);
          await previous;
        },
        select: () => ({
          from: (table: Table) => {
            const chain = {
              leftJoin: (_table: Table, condition: SQL) => {
                joinQueries.push(dialect.sqlToQuery(condition));
                return chain;
              },
              where: (condition: SQL) => {
                const query = dialect.sqlToQuery(condition);
                if (getTableName(table) === "automatic_pr_review_requests") {
                  return {
                    for: async (mode: string) => {
                      expect(mode).toBe("update");
                      const claim = claims.get(String(query.params[0]));
                      return claim &&
                        claim.state === "claimed" &&
                        claim.claimToken === query.params[2]
                        ? [claim]
                        : [];
                    },
                  };
                }
                activeQueries.push(query);
                return {
                  orderBy: () => ({
                    limit: async () => {
                      const [userId, owner, repo, pr, ...rest] = query.params;
                      const head = rest.at(-1);
                      const automatic = rest.includes("completed");
                      return rows
                        .filter(
                          (row) =>
                            row.userId === userId &&
                            String(row.repoOwner).toLowerCase() === owner &&
                            String(row.repoName).toLowerCase() === repo &&
                            row.prNumber === pr &&
                            ((["queued", "running"].includes(
                              String(row.status),
                            ) &&
                              row.headSha !== "issue" &&
                              (automatic ||
                                String(row.headSha).toLowerCase() === head)) ||
                              (automatic &&
                                row.status === "completed" &&
                                String(row.headSha).toLowerCase() === head)),
                        )
                        .slice(-1)
                        .map((row) => {
                          const session = artifacts.find(
                            (artifact) =>
                              artifact.table === "sessions" &&
                              artifact.id === row.sessionId &&
                              artifact.userId === row.userId &&
                              artifact.kind === "pr_review",
                          );
                          const chat = artifacts.find(
                            (artifact) =>
                              artifact.table === "chats" &&
                              artifact.id === row.chatId &&
                              artifact.sessionId === session?.id,
                          );
                          return {
                            ...row,
                            sessionId: session?.id ?? null,
                            chatId: chat?.id ?? null,
                          };
                        });
                    },
                  }),
                };
              },
            };
            return chain;
          },
        }),
        insert: (table: Table) => ({
          values: (row: Row) => {
            const tableName = getTableName(table);
            const insert = async () => {
              if (failInsertTable === tableName)
                throw new Error("fixture atomic insert failure");
              const value = { ...row, table: tableName };
              staged.push(value);
              return [value];
            };
            // Strict user-message insert is directly awaited rather than returning.
            const result = insert();
            return Object.assign(result, { returning: () => result });
          },
        }),
        update: (table: Table) => ({
          set: (patch: Row) => ({
            where: (condition: SQL) => ({
              returning: async () => {
                expect(getTableName(table)).toBe(
                  "automatic_pr_review_requests",
                );
                const query = dialect.sqlToQuery(condition);
                const id = String(query.params[0]);
                const row = claims.get(id);
                if (
                  !row ||
                  row.state !== "claimed" ||
                  row.claimToken !== query.params[2] ||
                  row.reviewRunId
                )
                  return [];
                stagedClaims.push([id, { ...row, ...patch }]);
                return [{ id }];
              },
            }),
          }),
        }),
      };
      try {
        const result = await fn(tx);
        for (const value of staged) {
          artifacts.push(value);
          if (value.table === "pr_review_runs") rows.push(value);
        }
        for (const [id, value] of stagedClaims) claims.set(id, value);
        return result;
      } finally {
        release?.();
      }
    },
  },
}));
const { createStandalonePrReviewSetup } = await import("./pr-review-admission");
const { createClaimedPrReviewSetup } =
  await import("./automatic-review-requests");
type Setup = Parameters<typeof createStandalonePrReviewSetup>[0];
const sha = "a".repeat(40);
function fixture(overrides: Partial<Setup["review"]> = {}): Setup {
  sequence++;
  const review: Setup["review"] = {
    userId: "payer1",
    repoOwner: "Owner",
    repoName: "Repo",
    prNumber: 7,
    headSha: sha,
    triggerType: "manual",
    status: "queued",
    ...overrides,
  };
  return {
    session: {
      id: "session-" + sequence,
      userId: review.userId,
      title: "Review",
      kind: "pr_review",
      readOnlyGithub: true,
      status: "running",
      repoOwner: review.repoOwner,
      repoName: review.repoName,
      prNumber: review.prNumber,
    },
    chat: { id: "chat-" + sequence, title: "Review", modelId: "fixture" },
    review,
    initialMessage: {
      id: "msg-" + sequence,
      parts: [{ type: "text", text: "Review" }],
    },
  };
}
function claimed(setup: Setup) {
  const id = automaticRequestId(setup.review);
  const token = "token-" + sequence;
  claims.set(id, {
    id,
    claimToken: token,
    state: "claimed",
    reviewRunId: null,
    scopeKey: automaticScopeKey(setup.review),
    userId: setup.review.userId,
    payload: { triggerType: setup.review.triggerType },
  });
  return { id, token };
}
beforeEach(() => {
  rows = [];
  artifacts = [];
  claims = new Map();
  locks = new Map();
  lockKeys = [];
  activeQueries = [];
  joinQueries = [];
  failInsertTable = null;
  sequence = 0;
});

test("two simultaneous manual transactions serialize same normalized scope and reserve one exact head", async () => {
  const first = fixture();
  const second = fixture({
    repoOwner: "owner",
    repoName: "repo",
    headSha: sha.toUpperCase(),
  });
  const results = await Promise.all([
    createStandalonePrReviewSetup(first),
    createStandalonePrReviewSetup(second),
  ]);
  expect(results.map((result) => result.kind)).toEqual(["created", "active"]);
  expect(rows).toHaveLength(1);
  expect(artifacts).toHaveLength(4);
  expect(lockKeys[0]).toBe(lockKeys[1]);
  expect(activeQueries[1]?.params).toEqual([
    "payer1",
    "owner",
    "repo",
    7,
    "queued",
    "running",
    "issue",
    sha,
  ]);
});

test("different head, payer or PR admitted and terminal rerun allowed", async () => {
  expect((await createStandalonePrReviewSetup(fixture())).kind).toBe("created");
  expect(
    (await createStandalonePrReviewSetup(fixture({ headSha: "b".repeat(40) })))
      .kind,
  ).toBe("created");
  expect(
    (await createStandalonePrReviewSetup(fixture({ userId: "payer2" }))).kind,
  ).toBe("created");
  expect(
    (await createStandalonePrReviewSetup(fixture({ prNumber: 8 }))).kind,
  ).toBe("created");
  if (!rows[0]) throw new Error("missing fixture review");
  rows[0].status = "completed";
  expect((await createStandalonePrReviewSetup(fixture())).kind).toBe("created");
  expect(rows).toHaveLength(5);
});

test("manual first vs automatic same-head contention allocates one bundle and clears automatic claim", async () => {
  const manual = fixture();
  const auto = fixture({ triggerType: "pr_opened" });
  const { id, token } = claimed(auto);
  const results = await Promise.all([
    createStandalonePrReviewSetup(manual),
    createClaimedPrReviewSetup(id, token, auto),
  ]);
  expect(results.map((result) => result.kind)).toEqual(["created", "active"]);
  expect(rows).toHaveLength(1);
  expect(claims.get(id)).toMatchObject({
    state: "discarded",
    claimToken: null,
    reviewRunId: null,
  });
});

test("automatic first vs manual same-head contention blocks manual via shared lock", async () => {
  const auto = fixture({ triggerType: "pr_opened" });
  const { id, token } = claimed(auto);
  const results = await Promise.all([
    createClaimedPrReviewSetup(id, token, auto),
    createStandalonePrReviewSetup(fixture()),
  ]);
  expect(results.map((result) => result.kind)).toEqual(["created", "active"]);
  expect(rows).toHaveLength(1);
  expect(claims.get(id)).toMatchObject({
    state: "claimed",
    reviewRunId: rows[0]?.id,
  });
});

test("automatic contention on a different head retains pending receipt for later recovery", async () => {
  const manual = fixture();
  const auto = fixture({
    triggerType: "pr_synchronize",
    headSha: "b".repeat(40),
  });
  const { id, token } = claimed(auto);
  const result = await Promise.all([
    createStandalonePrReviewSetup(manual),
    createClaimedPrReviewSetup(id, token, auto),
  ]);
  expect(result[1]).toMatchObject({ kind: "active", sameHead: false });
  expect(rows).toHaveLength(1);
  expect(claims.get(id)).toMatchObject({
    state: "pending",
    claimToken: null,
    reviewRunId: null,
  });
});

test("explicit custom mentions retain independent execution and issue-only task is not blocked", async () => {
  await createStandalonePrReviewSetup(fixture());
  expect(
    (
      await createStandalonePrReviewSetup(
        fixture({ triggerType: "pr_mention" }),
      )
    ).kind,
  ).toBe("created");
  expect(
    (
      await createStandalonePrReviewSetup(
        fixture({ triggerType: "pr_mention", headSha: "issue" }),
      )
    ).kind,
  ).toBe("created");
  expect(rows).toHaveLength(3);
});

test("failed atomic setup leaves no active reservation or partial artifacts; terminal retry may proceed", async () => {
  failInsertTable = "chat_messages";
  await expect(createStandalonePrReviewSetup(fixture())).rejects.toThrow(
    "fixture atomic insert failure",
  );
  expect(rows).toHaveLength(0);
  expect(artifacts).toHaveLength(0);
  failInsertTable = null;
  expect((await createStandalonePrReviewSetup(fixture())).kind).toBe("created");
});

test("malformed legacy review link still blocks duplicate but omits unowned session and chat IDs", async () => {
  await createStandalonePrReviewSetup(fixture());
  const session = artifacts.find((artifact) => artifact.table === "sessions");
  if (!session) throw new Error("missing fixture session");
  session.userId = "different-payer";
  expect(await createStandalonePrReviewSetup(fixture())).toMatchObject({
    kind: "active",
    run: { id: rows[0]?.id, chatId: null, sessionId: null },
  });
  expect(rows).toHaveLength(1);
  expect(
    joinQueries.some((query) =>
      query.sql.includes('"sessions"."user_id" = "pr_review_runs"."user_id"'),
    ),
  ).toBe(true);
  expect(
    joinQueries.some((query) =>
      query.sql.includes('"chats"."session_id" = "sessions"."id"'),
    ),
  ).toBe(true);
});

test("automatic setup rechecks completed same-head manual run inside lock and discards receipt; manual terminal rerun remains allowed", async () => {
  await createStandalonePrReviewSetup(fixture());
  if (!rows[0]) throw new Error("missing fixture review");
  rows[0].status = "completed";
  const auto = fixture({ triggerType: "pr_opened" });
  const { id, token } = claimed(auto);
  expect(await createClaimedPrReviewSetup(id, token, auto)).toMatchObject({
    kind: "active",
    sameHead: true,
    run: { status: "completed" },
  });
  expect(claims.get(id)).toMatchObject({
    state: "discarded",
    claimToken: null,
    reviewRunId: null,
  });
  expect(rows).toHaveLength(1);
  expect((await createStandalonePrReviewSetup(fixture())).kind).toBe("created");
});
