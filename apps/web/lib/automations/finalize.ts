import {
  finalizeAutomationRunRecord,
  finalizePrReviewRunRecord,
  getAutomationById,
  getAutomationRunById,
  getPrReviewRunById,
  getRepoReviewConfig,
} from "@/lib/db/automations";
import type { PrReviewFinding } from "@/lib/db/schema";
import {
  sendAutomationCompletedEmail,
  sendAutomationFailedEmail,
  sendPrReviewCompletedEmail,
} from "@/lib/email/client";
import { verifyRepoAccess } from "@/lib/github/access";
import {
  getAppJwt,
  isGitHubAppConfigured,
  mintInstallationToken,
  mintReadOnlyInstallationToken,
  revokeInstallationToken,
} from "@/lib/github/app";

const APP_URL = (
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.APP_URL ||
  "https://entry-agents.dev"
).replace(/\/+$/, "");

export function extractPrReviewPayload(assistantText: string): {
  verdict: "approve" | "comment" | "request_changes";
  summary: string;
  findings: PrReviewFinding[];
  confidence: number | null;
  isStructuredReview: boolean;
} {
  const jsonBlockMatch = assistantText.match(
    /```(?:json)?\s*([\s\S]*?"verdict"[\s\S]*?)```/i,
  );
  if (jsonBlockMatch?.[1]) {
    try {
      const parsed = JSON.parse(jsonBlockMatch[1]) as {
        verdict?: string;
        summary?: string;
        confidence?: unknown;
        findings?: Array<Record<string, unknown>>;
      };
      const rawVerdict = String(parsed.verdict ?? "comment").toLowerCase();
      const verdict: "approve" | "comment" | "request_changes" =
        rawVerdict === "approve"
          ? "approve"
          : rawVerdict === "request_changes"
            ? "request_changes"
            : "comment";
      const allowedSev = new Set(["critical", "high", "medium", "low", "nit"]);
      const findings: PrReviewFinding[] = Array.isArray(parsed.findings)
        ? parsed.findings
            .slice(0, 30)
            .filter(
              (f) => f && typeof f === "object" && typeof f.title === "string",
            )
            .map((f) => {
              const sev = String(f.severity ?? "medium").toLowerCase();
              return {
                severity: (allowedSev.has(sev)
                  ? sev
                  : "medium") as PrReviewFinding["severity"],
                title: String(f.title)
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 180),
                ...(typeof f.file === "string"
                  ? { file: f.file.slice(0, 260) }
                  : {}),
                ...(typeof f.line === "number" && Number.isInteger(f.line)
                  ? { line: f.line }
                  : {}),
                description: String(f.description ?? "").slice(0, 1000),
                ...(typeof f.suggestion === "string"
                  ? { suggestion: f.suggestion.slice(0, 800) }
                  : {}),
              };
            })
        : [];
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : assistantText.replace(jsonBlockMatch[0], "").trim().slice(0, 1200);
      const rawConfidence =
        typeof parsed.confidence === "number" ? parsed.confidence : Number.NaN;
      const confidence =
        Number.isFinite(rawConfidence) &&
        rawConfidence >= 0 &&
        rawConfidence <= 5
          ? Math.round(rawConfidence)
          : null;
      return {
        verdict,
        summary,
        findings,
        confidence,
        isStructuredReview: true,
      };
    } catch {
      // Fall through to plain reply
    }
  }

  return {
    verdict: "comment",
    summary: assistantText.trim().slice(0, 3500),
    findings: [],
    confidence: null,
    isStructuredReview: false,
  };
}

/**
 * Resolve a GitHub App *installation* token for posting bot reviews/comments.
 *
 * STRICT bot-only policy: automated PR reviews and @entry-agents bot replies
 * must ALWAYS be authored by the Entry GitHub App bot
 * (`entry-agents[bot]`). We deliberately never fall back to the connected
 * user's personal/OAuth token — posting as the user misattributes bot output,
 * can approve the user's own PRs incorrectly, and bypasses the app's
 * permission scoping. If no installation token can be minted we return null
 * and the caller posts nothing (fail closed).
 */
async function resolveGithubBotToken(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
}): Promise<{ token: string } | null> {
  if (!isGitHubAppConfigured()) {
    console.warn(
      "[automations/finalize] GitHub App not configured; refusing to post bot review as user",
    );
    return null;
  }

  // verifyRepoAccess resolves the installation + repository for this repo.
  // It needs the owning user's GitHub connection only to LOCATE the
  // installation — the token we mint and post with is always the app's.
  const access = await verifyRepoAccess({
    userId: params.userId,
    owner: params.repoOwner,
    repo: params.repoName,
    requiredUserPermission: "read",
  }).catch(() => ({ ok: false as const }));

  let installationId: number | null = access.ok ? access.installationId : null;
  let repositoryId: number | null = access.ok ? access.repositoryId : null;

  // The DB lookup misses when the app is installed on an account that has no
  // Entry user row (e.g. `entryagents`, with `thirdbase1` as collaborator) —
  // the installation exists on GitHub even though no github_installations row
  // does. Ask GitHub directly which installation covers this repo and resolve
  // the repository id through a metadata-only installation token.
  if (installationId === null) {
    const discovered = await discoverRepoInstallation({
      repoOwner: params.repoOwner,
      repoName: params.repoName,
    }).catch(() => null);
    installationId = discovered?.installationId ?? null;
    repositoryId = discovered?.repositoryId ?? null;
  }

  if (installationId === null || repositoryId === null) {
    console.warn(
      "[automations/finalize] No GitHub App installation found for repo; skipping bot post",
      { repoOwner: params.repoOwner, repoName: params.repoName },
    );
    return null;
  }

  const scoped = await mintInstallationToken({
    installationId,
    repositoryIds: [repositoryId],
    permissions: {
      pull_requests: "write",
      issues: "write",
      contents: "read",
    },
  }).catch(() => null);

  if (scoped?.token) {
    return { token: scoped.token };
  }
  console.warn(
    "[automations/finalize] Failed to mint installation token; skipping bot post",
  );
  return null;
}

/**
 * Ask GitHub which App installation covers `owner/repo`, then resolve the repo
 * id through a metadata-only installation token. Works with no DB rows — the
 * GitHub App API is the source of truth for installations.
 */
async function discoverRepoInstallation(params: {
  repoOwner: string;
  repoName: string;
}): Promise<{ installationId: number; repositoryId: number } | null> {
  const appJwt = await getAppJwt().catch(() => null);
  if (!appJwt) return null;

  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/installation`,
    {
      headers: {
        Authorization: `Bearer ${appJwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) return null;
  const installation = (await res.json()) as { id?: number };
  if (typeof installation.id !== "number") return null;

  const readToken = await mintReadOnlyInstallationToken(installation.id).catch(
    () => null,
  );
  if (!readToken) return null;
  try {
    const repoRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}`,
      {
        headers: {
          Authorization: `Bearer ${readToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!repoRes.ok) return null;
    const repoData = (await repoRes.json()) as { id?: number };
    if (typeof repoData.id !== "number") return null;
    return {
      installationId: installation.id,
      repositoryId: repoData.id,
    };
  } finally {
    await revokeInstallationToken(readToken).catch(() => {});
  }
}

export type BotInlineComment = {
  id: number;
  path: string;
  line: number;
  body: string;
  severity: string;
  title: string;
  key: string;
};

/**
 * Parse the leading header line of one of our inline comments:
 *   **[HIGH] Title**
 * Anchored at the start of the body (no multiline flag) so quoted text inside
 * a comment can never masquerade as a finding header.
 */
export function parseBotFindingHeader(
  body: string,
): { severity: string; title: string } | null {
  // Header line is `**[SEVERITY] Title**` where Title may itself contain
  // markdown (`**bold**`), so close on the LAST `**` of the first line.
  const firstLine = (body ?? "").split("\n", 1)[0] ?? "";
  const match = firstLine.match(/^\*\*\[([A-Za-z+]+)\]\s*(.+)\*\*\s*$/);
  if (!match?.[1] || !match[2]) return null;
  return { severity: match[1].trim().toUpperCase(), title: match[2].trim() };
}

/**
 * Stable identity for a finding across pushes. Line is deliberately NOT part
 * of the key — after a push GitHub shifts lines (and nulls `line` on outdated
 * comments), so keying on it would re-post the same finding as a duplicate.
 * Same identity is used for inline dedupe and for thread resolution.
 */
export function findingKey(
  path: string,
  location: number,
  severity: string,
  title: string,
): string {
  // Identity is path + title only — the same identity thread resolution uses.
  // Severity can fluctuate between non-deterministic reviews and line numbers
  // shift after a push, so neither belongs in the key.
  void location;
  void severity;
  return `${path}:${title}`;
}

/** Human-readable location for matching a comment to its thread. */
export function findingThreadKey(path: string, title: string): string {
  return `${path}:${title}`;
}

/**
 * All inline comments our bot has already posted on this PR, across pages.
 * Uses `line` (current) with a fallback to `original_line` so comments that
 * went outdated after a push still count (GitHub returns line: null once the
 * line moved; original_line keeps the original number).
 */
async function fetchExistingBotInlineComments(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  botLogin: string;
}): Promise<{ comments: BotInlineComment[]; complete: boolean }> {
  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const out: BotInlineComment[] = [];
  let complete = false;
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/comments?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${params.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
      },
    ).catch(() => null);
    if (!res?.ok) {
      console.warn(
        "[automations/finalize] Existing inline-comment scan incomplete; keeping full detail in body",
        {
          prNumber: params.prNumber,
          page,
          status: res?.status ?? "fetch-failed",
        },
      );
      return { comments: out, complete: false };
    }
    const rows = (await res.json().catch(() => [])) as Array<{
      id?: number;
      user?: { login?: string };
      path?: string;
      line?: number | null;
      original_line?: number | null;
      body?: string;
    }>;
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const row of rows) {
      if (row.user?.login !== params.botLogin) continue;
      if (typeof row.id !== "number" || !row.path) continue;
      // Identity is path+title (line is display-only); a comment whose line is
      // null after a push must still count for dedupe/resolution.
      const line =
        typeof row.line === "number"
          ? row.line
          : typeof row.original_line === "number"
            ? row.original_line
            : 0;
      const header = parseBotFindingHeader(row.body ?? "");
      if (!header) continue;
      out.push({
        id: row.id,
        path: row.path,
        line,
        body: row.body ?? "",
        severity: header.severity,
        title: header.title,
        key: findingKey(row.path, line, header.severity, header.title),
      });
    }
    if (rows.length < 100) {
      complete = true;
      break;
    }
  }
  return { comments: out, complete };
}

/**
 * Reply "Addressed in commit <sha>" and resolve the review thread for any
 * previously-posted inline comment whose finding (path + title) is no longer
 * in the current review — the CodeRabbit lifecycle ("Addressed in commit").
 * Best effort: never throws.
 */
async function resolveAddressedThreads(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
  existing: BotInlineComment[];
  currentFindings: PrReviewFinding[];
  structured: boolean;
}): Promise<void> {
  // Only resolve when the review actually examined the PR and produced a
  // structured verdict. An unstructured fallback (no parsed JSON) or an
  // approve with no findings must NOT mark every old finding addressed.
  if (!params.structured) return;
  if (!/^[0-9a-f]{7,40}$/i.test(params.headSha)) return;
  if (params.existing.length === 0) return;

  const current = new Set(
    params.currentFindings
      .filter((f) => f.file)
      .map((f) => findingThreadKey(f.file as string, f.title)),
  );
  const addressed = params.existing.filter(
    (c) => !current.has(findingThreadKey(c.path, c.title)),
  );
  if (addressed.length === 0) return;

  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const headers = {
    Authorization: `Bearer ${params.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };

  // Map every comment databaseId -> { threadId, isResolved } (paginated, all
  // comments per thread) so replies work too. Best effort. Resolved threads
  // are skipped in the reply loop so we never re-post "Addressed in" on an
  // already-closed thread.
  const threadByCommentId = new Map<
    number,
    { threadId: string; isResolved: boolean }
  >();
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const query = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
      repository(owner:$owner,name:$repo){
        pullRequest(number:$number){
          reviewThreads(first:100, after:$cursor){
            pageInfo{ hasNextPage endCursor }
            nodes{ id isResolved comments(first:100){ nodes{ databaseId } } }
          }
        }
      }
    }`;
    const gql = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers,
      body: JSON.stringify({
        query,
        variables: {
          owner: params.repoOwner,
          repo: params.repoName,
          number: params.prNumber,
          cursor,
        },
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!gql?.ok) break;
    const json = (await gql.json().catch(() => null)) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              nodes?: Array<{
                id?: string;
                isResolved?: boolean;
                comments?: { nodes?: Array<{ databaseId?: number }> };
              }>;
            };
          };
        };
      };
    } | null;
    const threads =
      json?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
    for (const node of threads) {
      if (!node.id) continue;
      for (const c of node.comments?.nodes ?? []) {
        if (typeof c.databaseId === "number") {
          threadByCommentId.set(c.databaseId, {
            threadId: node.id,
            isResolved: node.isResolved === true,
          });
        }
      }
    }
    const pageInfo =
      json?.data?.repository?.pullRequest?.reviewThreads?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    cursor = pageInfo.endCursor;
  }

  for (const comment of addressed) {
    const thread = threadByCommentId.get(comment.id);
    // Already resolved: do not spam another "Addressed in" reply.
    if (thread?.isResolved) continue;
    const shortSha = params.headSha.slice(0, 7);
    const replyRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/comments/${comment.id}/replies`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ body: `Addressed in ${shortSha}` }),
        signal: AbortSignal.timeout(15_000),
      },
    ).catch(() => null);
    // Leave the thread open if the note could not be posted; it will be
    // retried on the next review rather than closing silently.
    if (!replyRes?.ok) continue;
    if (thread) {
      await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers,
        body: JSON.stringify({
          query: `mutation($threadId:ID!){ resolveReviewThread(input:{threadId:$threadId}){ thread{ isResolved } } }`,
          variables: { threadId: thread.threadId },
        }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null);
    }
  }
}

/**
 * Build the review body. Findings already rendered as inline comments show a
 * one-line index entry (severity, title, location) with the detail living on
 * the line; everything else (unanchored, or anchored but already commented in
 * an earlier review so not re-posted) keeps full detail + Fix link in the
 * body so a review is always self-sufficient.
 */
export function buildReviewBodyLines(args: {
  verdictBadge: string;
  confidence?: number | null;
  summary: string;
  findings: PrReviewFinding[];
  inlineRenderedIdx: Set<number>;
  fixUrl: string;
  chatUrl: string;
  reviewCounter?: number;
}): string[] {
  const { verdictBadge, confidence, summary, findings, inlineRenderedIdx } =
    args;
  const { fixUrl, chatUrl } = args;
  const lines: string[] = [
    `### Entry Automated Review — **${verdictBadge}**${typeof confidence === "number" ? ` · Confidence ${confidence}/5` : ""}`,
    "",
    summary || "Review completed.",
  ];

  if (findings.length > 0) {
    lines.push("", "#### Findings");
    findings.forEach((f, idx) => {
      const loc = f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
      const severity = `**[${f.severity.toUpperCase()}]**`;
      if (inlineRenderedIdx.has(idx)) {
        lines.push(`${idx + 1}. ${severity} ${f.title}${loc}`);
      } else {
        lines.push(
          `${idx + 1}. ${severity} **${f.title}**${loc} — [Fix this in Entry →](${`${fixUrl}&findingIndex=${idx}`})`,
        );
        if (f.description) lines.push(`   ${f.description}`);
        if (f.suggestion) lines.push(`   *Suggestion:* ${f.suggestion}`);
      }
    });
  }

  lines.push(
    "",
    "---",
    findings.length > 0
      ? `[**Fix all in Entry →**](${fixUrl}) · [View full review chat](${chatUrl})${typeof args.reviewCounter === "number" ? ` · Reviews (${args.reviewCounter})` : ""}`
      : `[Open review chat in Entry →](${chatUrl})${typeof args.reviewCounter === "number" ? ` · Reviews (${args.reviewCounter})` : ""}`,
  );
  return lines;
}

/** Count prior reviews by our bot on this PR (paginated, best effort). */
async function fetchBotReviewCount(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  botLogin: string;
}): Promise<number> {
  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  let count = 0;
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/reviews?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${params.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
      },
    ).catch(() => null);
    if (!res?.ok) break;
    const rows = (await res.json().catch(() => [])) as Array<{
      user?: { login?: string };
    }>;
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) {
      if (r.user?.login === params.botLogin) count += 1;
    }
    if (rows.length < 100) break;
  }
  return count;
}

/**
 * Best-effort per-PR posting lease. Two near-simultaneous webhook deliveries
 * for the same repo+PR+commit must not both post the same review/comments.
 * Uses a Postgres session advisory lock (non-blocking). Returns a release fn;
 * `acquired:false` means another run is already posting. If the database is
 * unavailable (tests/local), we proceed (acquired:true) rather than blocking.
 */
async function acquirePostingLease(key: string): Promise<{
  acquired: boolean;
  release: () => Promise<void>;
}> {
  let lockId = 0;
  for (let i = 0; i < key.length; i++) {
    lockId = (lockId * 31 + key.charCodeAt(i)) | 0;
  }
  try {
    const { db } = await import("@/lib/db/client");
    const { sql } = await import("drizzle-orm");
    const rows = (await db.execute(
      sql`select pg_try_advisory_lock(${lockId}) as ok`,
    )) as Array<{ ok?: boolean }>;
    const ok = rows?.[0]?.ok === true;
    if (!ok) return { acquired: false, release: async () => {} };
    return {
      acquired: true,
      release: async () => {
        await db
          .execute(sql`select pg_advisory_unlock(${lockId})`)
          .catch(() => {});
      },
    };
  } catch {
    return { acquired: true, release: async () => {} };
  }
}

async function postGithubReviewOrComment(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
  chatId: string;
  prReviewRunId: string;
  isMentionCustomTask: boolean;
  verdict: "approve" | "comment" | "request_changes";
  summary: string;
  findings: PrReviewFinding[];
  confidence?: number | null;
  structured?: boolean;
  idempotencyKey?: string;
  rawAssistantText: string;
}): Promise<{ reviewId?: string; commentUrl?: string }> {
  const tokenInfo = await resolveGithubBotToken({
    userId: params.userId,
    repoOwner: params.repoOwner,
    repoName: params.repoName,
  });
  if (!tokenInfo) return {};

  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const headers = {
    Authorization: `Bearer ${tokenInfo.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "EntryBot/1.0",
  };

  const chatUrl = `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`;
  const fixUrl = `${chatUrl}?fixPrReviewRunId=${encodeURIComponent(params.prReviewRunId)}`;

  // Serialize posting per repo+PR+commit so near-simultaneous deliveries
  // (a mention racing a push, or repeated mentions) don't double-post.
  const lease = await acquirePostingLease(
    `pr-review-post:${params.repoOwner}/${params.repoName}#${params.prNumber}@${params.headSha}`,
  );
  if (!lease.acquired) {
    return {};
  }

  try {
    // For custom "@entry-agents <anything>" mentions on PRs or Issues, post a clean issue comment reply
    if (params.isMentionCustomTask || params.headSha === "issue") {
      const cleanBody = params.rawAssistantText.trim().slice(0, 60_000);
      const commentBody = [
        cleanBody || params.summary || "Completed request.",
        "",
        "---",
        `[Open in Entry →](${chatUrl})`,
      ].join("\n");

      const res = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/issues/${params.prNumber}/comments`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: commentBody }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (res.ok) {
        const data = (await res.json()) as { id?: number; html_url?: string };
        return {
          reviewId: data.id ? String(data.id) : undefined,
          commentUrl: data.html_url,
        };
      }
      return {};
    }

    // Structured Pull Request Review

    // Findings anchored to file+line get their detail in an INLINE review
    // comment; the body keeps a compact index for them. Everything else
    // (unanchored, or anchored but already posted earlier and therefore not
    // re-posted) keeps full detail + Fix link in the body so nothing is lost.
    const botLogin = `${(
      process.env.NEXT_PUBLIC_GITHUB_APP_SLUG || "entry-agents"
    )
      .trim()
      .toLowerCase()}[bot]`;
    const existingScan = await fetchExistingBotInlineComments({
      token: tokenInfo.token,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
      prNumber: params.prNumber,
      botLogin,
    });
    const existingInline = existingScan.comments;
    const existingKeys = new Set(existingInline.map((c) => c.key));

    // Idempotency guard: two near-simultaneous deliveries for the same
    // PR+commit must not both post the same review/comments. A short-lived
    // advisory lock on the PR run key serializes posting; if the lock is busy
    // we still post the summary (dedupe below skips already-posted inline
    // comments once the other run finishes) but never duplicate inlines.
    const inlineComments: Array<{
      path: string;
      line: number;
      side: "RIGHT";
      body: string;
    }> = [];
    const inlineRenderedIdx = new Set<number>();
    for (const [idx, f] of params.findings.entries()) {
      if (!f.file || typeof f.line !== "number") continue;
      // Incomplete scan: don't risk re-posting duplicates — keep full detail
      // in the body instead of posting inline comments.
      if (!existingScan.complete) continue;
      const key = findingKey(f.file, f.line, f.severity, f.title);
      if (existingKeys.has(key)) continue; // already commented on a past review
      inlineRenderedIdx.add(idx);
      inlineComments.push({
        path: f.file,
        line: f.line,
        side: "RIGHT",
        body: [
          `**[${f.severity.toUpperCase()}] ${f.title}**`,
          "",
          ...(f.description ? [f.description] : []),
          ...(f.suggestion ? ["", `*Suggestion:* ${f.suggestion}`] : []),
          "",
          `[Fix this in Entry →](${`${fixUrl}&findingIndex=${idx}`})`,
        ].join("\n"),
      });
    }

    const verdictBadge =
      params.verdict === "approve"
        ? "Approved"
        : params.verdict === "request_changes"
          ? "Changes Requested"
          : "Comment";

    const ghEvent =
      params.verdict === "approve"
        ? "APPROVE"
        : params.verdict === "request_changes"
          ? "REQUEST_CHANGES"
          : "COMMENT";

    // Build body lines; `inlineRenderedIdx` shrinks to empty on a
    // summary-only retry so the body becomes self-sufficient again.
    // Greptile-style footer: how many times this PR has been reviewed.
    const priorReviews = await fetchBotReviewCount({
      token: tokenInfo.token,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
      prNumber: params.prNumber,
      botLogin,
    }).catch(() => 0);
    const reviewCounter = priorReviews + 1;

    const makeLines = (inlineIdx: Set<number>) =>
      buildReviewBodyLines({
        verdictBadge,
        confidence: params.confidence,
        summary: params.summary,
        findings: params.findings,
        inlineRenderedIdx: inlineIdx,
        fixUrl,
        chatUrl,
        reviewCounter,
      });

    const postReview = (
      comments: typeof inlineComments,
      inlineIdx: Set<number>,
    ) =>
      fetch(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/reviews`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            commit_id:
              params.headSha && params.headSha.length >= 7
                ? params.headSha
                : undefined,
            body: makeLines(inlineIdx).join("\n"),
            event: ghEvent,
            ...(comments.length > 0 ? { comments } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
        },
      );

    // Attempt PR review API with inline comments; if GitHub rejects a line
    // (stale/outside diff), retry summary-only WITH FULL DETAIL in the body.
    let reviewRes = await postReview(inlineComments, inlineRenderedIdx);
    if (!reviewRes.ok && inlineComments.length > 0) {
      reviewRes = await postReview([], new Set<number>());
    }

    if (reviewRes.ok) {
      // Lifecycle: resolve threads for findings that are no longer present.
      await resolveAddressedThreads({
        token: tokenInfo.token,
        repoOwner: params.repoOwner,
        repoName: params.repoName,
        prNumber: params.prNumber,
        headSha: params.headSha,
        existing: existingInline,
        currentFindings: params.findings,
        structured: params.structured === true,
      }).catch(() => {});

      const data = (await reviewRes.json()) as {
        id?: number;
        html_url?: string;
      };
      return {
        reviewId: data.id ? String(data.id) : undefined,
        commentUrl: data.html_url,
      };
    }

    const fallbackRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues/${params.prNumber}/comments`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ body: makeLines(new Set<number>()).join("\n") }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (fallbackRes.ok) {
      const data = (await fallbackRes.json()) as {
        id?: number;
        html_url?: string;
      };
      return {
        reviewId: data.id ? String(data.id) : undefined,
        commentUrl: data.html_url,
      };
    }
    return {};
  } catch (err) {
    console.warn(
      "[automations/finalize] Failed posting GitHub review/comment:",
      err,
    );
    return {};
  } finally {
    await lease.release().catch(() => {});
    // tokenInfo always holds a GitHub App installation token (bot-only
    // policy in resolveGithubBotToken) — always revoke after use.
    await revokeInstallationToken(tokenInfo.token).catch(() => {});
  }
}

export async function finalizeAutomationOrPrReviewRun(params: {
  automationRunId?: string;
  automationId?: string;
  prReviewRunId?: string;
  isMentionCustomTask?: boolean;
  chatId: string;
  userId: string;
  workflowStatus: "completed" | "failed" | "aborted";
  assistantText: string;
  errorMessage?: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}): Promise<void> {
  // 1. Finalize Automation Run
  if (params.automationRunId && params.automationId) {
    const existingRun = await getAutomationRunById(params.automationRunId);
    if (
      existingRun &&
      (existingRun.status === "queued" || existingRun.status === "running")
    ) {
      const status =
        params.workflowStatus === "aborted"
          ? "cancelled"
          : params.workflowStatus === "failed"
            ? "failed"
            : "succeeded";

      const summary = params.assistantText.trim().slice(0, 1200) || null;
      const result = await finalizeAutomationRunRecord({
        runId: params.automationRunId,
        automationId: params.automationId,
        status,
        summary,
        errorMessage: params.errorMessage ?? null,
        costUsd: params.costUsd,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        durationMs: params.durationMs,
      });

      const automation = await getAutomationById(params.automationId);
      if (automation && automation.notifyEmailOn !== "never") {
        if (status === "succeeded" && automation.notifyEmailOn === "always") {
          await sendAutomationCompletedEmail({
            userId: params.userId,
            automationRunId: params.automationRunId,
            automationName: automation.name,
            chatId: params.chatId,
            summary: summary || "Completed cleanly.",
            durationMs: params.durationMs,
            costUsd: params.costUsd,
          }).catch(() => {});
        } else if (status === "failed") {
          await sendAutomationFailedEmail({
            userId: params.userId,
            automationRunId: params.automationRunId,
            automationName: automation.name,
            chatId: params.chatId,
            errorSummary: params.errorMessage || "Automation run failed.",
            autoPaused: result.autoPaused,
          }).catch(() => {});
        }
      }
    }
  }

  // 2. Finalize PR Review / @entry-agents Bot Run
  if (params.prReviewRunId) {
    const existingReview = await getPrReviewRunById(params.prReviewRunId);
    if (
      existingReview &&
      (existingReview.status === "queued" ||
        existingReview.status === "running")
    ) {
      if (params.workflowStatus === "aborted") {
        await finalizePrReviewRunRecord({
          runId: params.prReviewRunId,
          status: "cancelled",
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });
        return;
      }

      if (params.workflowStatus === "failed") {
        await finalizePrReviewRunRecord({
          runId: params.prReviewRunId,
          status: "failed",
          errorMessage: params.errorMessage ?? "PR review run failed.",
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });
        return;
      }

      const extracted = extractPrReviewPayload(params.assistantText);
      const isCustom =
        Boolean(params.isMentionCustomTask) || !extracted.isStructuredReview;

      const posted = await postGithubReviewOrComment({
        userId: params.userId,
        repoOwner: existingReview.repoOwner,
        repoName: existingReview.repoName,
        prNumber: existingReview.prNumber,
        headSha: existingReview.headSha,
        chatId: params.chatId,
        prReviewRunId: existingReview.id,
        isMentionCustomTask: isCustom,
        verdict: extracted.verdict,
        summary: extracted.summary,
        findings: extracted.findings,
        confidence: extracted.confidence,
        structured: extracted.isStructuredReview,
        rawAssistantText: params.assistantText,
      });

      await finalizePrReviewRunRecord({
        runId: existingReview.id,
        status: "completed",
        verdict: extracted.verdict,
        summary: extracted.summary,
        findings: extracted.findings,
        githubReviewId: posted.reviewId ?? null,
        githubCommentUrl: posted.commentUrl ?? null,
        costUsd: params.costUsd,
        durationMs: params.durationMs,
      });

      const cfg = await getRepoReviewConfig(
        params.userId,
        existingReview.repoOwner,
        existingReview.repoName,
      ).catch(() => undefined);

      if (cfg?.notifyEmail !== false) {
        await sendPrReviewCompletedEmail({
          userId: params.userId,
          prReviewRunId: existingReview.id,
          repoFullName: `${existingReview.repoOwner}/${existingReview.repoName}`,
          prNumber: existingReview.prNumber,
          prTitle: existingReview.prTitle,
          verdict: extracted.verdict,
          findingsCount: extracted.findings.length,
          summary: extracted.summary,
          chatId: params.chatId,
        }).catch(() => {});
      }
    }
  }
}
