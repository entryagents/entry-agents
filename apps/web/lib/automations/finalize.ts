import { classifyAutomationOutcome } from "./outcome";
import { retryManagedRunLookup } from "./finalize-read";
import {
  verifiedReviewCoverageBaseSha,
  type collectReviewCoverageEvidence,
} from "@/lib/review/coverage-evidence";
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
import {
  verifyReviewRepoAccess,
  getReviewPullRequest,
} from "@/lib/github/review-repo-access";
import {
  isGitHubAppConfigured,
  mintInstallationToken,
  revokeInstallationToken,
} from "@/lib/github/app";

import {
  extractMentionReply,
  extractPrReviewPayload,
} from "@/lib/review/publishable-output";

const APP_URL = (
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.APP_URL ||
  "https://entry-agents.dev"
).replace(/\/+$/, "");

export { extractPrReviewPayload } from "@/lib/review/publishable-output";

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

  const access = await verifyReviewRepoAccess(params);
  if (!access) return null;
  const { installationId, repositoryId } = access;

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

export type BotInlineComment = {
  id: number;
  path: string;
  line: number;
  body: string;
  severity: string;
  title: string;
  /** True when GitHub nulled `line` after a push — the anchored code changed. */
  outdated: boolean;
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

/** Body text after the header line (the finding's description), up to the
 * *Suggestion:* / Fix-link parts, used only to disambiguate the finding key. */
export function parseBotFindingDescription(body: string): string {
  const lines = (body ?? "").split("\n");
  const parts: string[] = [];
  for (const line of lines.slice(1)) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("*Suggestion:*") || t.startsWith("[Fix this in Entry"))
      break;
    parts.push(t);
  }
  return parts.join(" ").slice(0, 500);
}

/**
 * Stable identity for a finding. Line is part of the identity so two distinct
 * findings at different lines that happen to share a title are not conflated.
 * Outdated comments (where GitHub nulled `line` after a push) are matched by
 * `findingThreadKey` (path + normalized title) instead, since the line may
 * have shifted.
 */
export function findingKey(
  path: string,
  location: number,
  severity: string,
  title: string,
  description?: string,
): string {
  // Severity and description are intentionally ignored: severity fluctuates
  // and the model rewords descriptions between reviews.
  void severity;
  void description;
  return `${path}:${normalizeFindingTitle(title)}:${location}`;
}

/** Lowercase, collapse whitespace and drop punctuation for stable matching. */
export function normalizeFindingTitle(title: string): string {
  const lowered = (title ?? "").trim().toLowerCase();
  const ascii = lowered.replace(/[^a-z0-9]+/g, " ").trim();
  if (ascii) return ascii;
  if (!lowered) return "";
  // Non-Latin / punctuation-only titles: keep a stable hash of the original
  // instead of collapsing every such finding to an empty key.
  let hash = 0;
  for (let i = 0; i < lowered.length; i++) {
    hash = (hash * 31 + lowered.charCodeAt(i)) | 0;
  }
  return `t${(hash >>> 0).toString(36)}`;
}

/** Do two finding titles describe the same issue despite rewording? */
export function titlesSimilar(a: string, b: string): boolean {
  const na = normalizeFindingTitle(a);
  const nb = normalizeFindingTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ta = new Set(na.split(" ").filter(Boolean));
  const tb = new Set(nb.split(" ").filter(Boolean));
  // Symmetric Jaccard; short titles (<3 tokens) require exact match only so
  // a one-word title does not match every title containing that word.
  if (ta.size < 3 || tb.size < 3) return false;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  const union = ta.size + tb.size - shared;
  return union > 0 && shared / union >= 0.5;
}

/**
 * Looser identity (path + normalized title, drops line/severity/description)
 * used to match outdated comments whose line shifted after a push and to keep
 * a thread open for a reworded finding.
 */
export function findingThreadKey(path: string, title: string): string {
  return `${path}:${normalizeFindingTitle(title)}`;
}

/**
 * Does an existing bot comment already cover a finding?
 * Current comments must match path + similar title + exact line so two
 * distinct findings sharing a title at different lines are not conflated.
 * Outdated comments (line nulled/shifted after a push) match on path + title.
 */
export function existingCommentMatchesFinding(
  comment: { path: string; line: number; title: string; outdated: boolean },
  finding: { file?: string; line?: number; title: string },
): boolean {
  if (!finding.file || typeof finding.line !== "number") return false;
  if (comment.path !== finding.file) return false;
  if (!titlesSimilar(comment.title, finding.title)) return false;
  if (!comment.outdated) return comment.line === finding.line;
  return true;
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
      `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/comments?per_page=100&sort=created&direction=desc&page=${page}`,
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
    if (!Array.isArray(rows)) break;
    if (rows.length === 0) {
      // Empty page = we've read everything (incl. the normal first-review
      // case with zero existing inline comments). Must be complete=true or
      // inline posting is disabled and dedupe never engages.
      complete = true;
      break;
    }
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
        outdated: typeof row.line !== "number",
      });
    }
    if (rows.length < 100) {
      complete = true;
      break;
    }
    if (page === 10) {
      // Hit the page cap: we have the newest 1000 comments, which is enough to
      // dedupe realistically. Treat as complete so inline posting still works.
      console.warn(
        "[automations/finalize] Existing inline-comment scan hit page cap; deduping against first 1000",
        { prNumber: params.prNumber },
      );
      complete = true;
    }
  }
  return { comments: out, complete };
}

/**
 * Reply a non-resolution notice to previously-posted inline comments whose
 * finding is no longer reported. Never infer a fix from absence. Threads are intentionally NOT resolved:
 * an outdated line only means the code shifted, not that the finding was
 * fixed; a human closes the thread after confirming.
 * Best effort: never throws.
 */
/**
 * Pure predicate: which previously-posted bot comments are outdated and not
 * repeated in the new review? These are not verified fixes.
 *
 * Guards (all required):
 *  - the review was structured (parsed JSON, real verdict)
 *  - not an approve-with-zero-findings (which would otherwise resolve every
 *    outdated thread just because the model output no findings)
 *  - the comment is outdated (anchored code actually changed)
 *  - the finding is no longer reported (exact or fuzzy title match on the
 *    same path keeps its thread open)
 */
export function selectAddressedComments(params: {
  existing: BotInlineComment[];
  currentFindings: PrReviewFinding[];
  structured: boolean;
  verdict?: string | null;
}): BotInlineComment[] {
  if (!params.structured) return [];
  if (
    params.currentFindings.length === 0 &&
    (params.verdict === "approve" || params.verdict === "comment")
  ) {
    return [];
  }
  const currentFindings = params.currentFindings.filter((f) => f.file);
  // Findings exist but none are anchored: the review still reports problems,
  // so it is NOT an all-clear — do not resolve outdated threads.
  if (currentFindings.length === 0) return [];
  const current = new Set(
    currentFindings.map((f) => findingThreadKey(f.file as string, f.title)),
  );
  return params.existing.filter((c) => {
    if (!c.outdated) return false;
    if (current.has(findingThreadKey(c.path, c.title))) return false;
    const stillReported = currentFindings.some(
      (f) => f.file === c.path && titlesSimilar(f.title, c.title),
    );
    return !stillReported;
  });
}

/** True when a prior bot thread follow-up already exists, including legacy notices. */
export function buildReviewThreadFollowUp(headSha: string): string {
  return `Not repeated in the review of ${headSha.slice(0, 7)}. The original finding has not been independently verified as fixed; please check it before resolving this thread.`;
}
export function hasBotAddressedReply(
  comments: Array<{ author?: { login?: string } | null; body?: string }>,
  botLogin: string | undefined,
): boolean {
  if (!botLogin) return false;
  return comments.some(
    (c) =>
      c.author?.login === botLogin &&
      typeof c.body === "string" &&
      /^(?:Addressed in|Not repeated in the review of) [0-9a-f]{7,40}\b/i.test(
        c.body.trim(),
      ),
  );
}

/**
 * Map comment databaseId -> thread resolution state for this PR (paginated
 * GraphQL). Used both to exclude already-resolved threads from inline dedupe
 * (a fixed-then-reintroduced finding must comment again) and to skip spamming
 * "Addressed in" replies on resolved threads.
 */
async function fetchThreadResolutionByCommentId(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  botLogin?: string;
}): Promise<Map<
  number,
  { threadId: string; isResolved: boolean; hasAddressedReply: boolean }
> | null> {
  const map = new Map<
    number,
    { threadId: string; isResolved: boolean; hasAddressedReply: boolean }
  >();
  const headers = {
    Authorization: `Bearer ${params.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const query = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
      repository(owner:$owner,name:$repo){
        pullRequest(number:$number){
          reviewThreads(first:100, after:$cursor){
            pageInfo{ hasNextPage endCursor }
            nodes{ id isResolved comments(first:100){ nodes{ databaseId author{ login } body } } }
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
    if (!gql?.ok) return null;
    const json = (await gql.json().catch(() => null)) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              nodes?: Array<{
                id?: string;
                isResolved?: boolean;
                comments?: {
                  nodes?: Array<{
                    databaseId?: number;
                    author?: { login?: string } | null;
                    body?: string;
                  }>;
                };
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
      const nodes = node.comments?.nodes ?? [];
      // A prior "Addressed in <sha>" reply from the bot means this thread was
      // already annotated on an earlier review; never reply again.
      const hasAddressedReply = hasBotAddressedReply(nodes, params.botLogin);
      for (const c of nodes) {
        if (typeof c.databaseId === "number") {
          map.set(c.databaseId, {
            threadId: node.id,
            isResolved: node.isResolved === true,
            hasAddressedReply,
          });
        }
      }
    }
    const pageInfo =
      json?.data?.repository?.pullRequest?.reviewThreads?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    cursor = pageInfo.endCursor;
  }
  return map;
}

type ThreadStateMap = Map<
  number,
  { threadId: string; isResolved: boolean; hasAddressedReply: boolean }
>;

async function resolveAddressedThreads(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
  botLogin: string;
  existing: BotInlineComment[];
  currentFindings: PrReviewFinding[];
  structured: boolean;
  verdict?: string | null;
  threadByCommentId?: ThreadStateMap | null;
}): Promise<void> {
  if (!/^[0-9a-f]{7,40}$/i.test(params.headSha)) return;
  if (params.existing.length === 0) return;

  const addressed = selectAddressedComments({
    existing: params.existing,
    currentFindings: params.currentFindings,
    structured: params.structured,
    verdict: params.verdict,
  });
  if (addressed.length === 0) return;

  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const headers = {
    Authorization: `Bearer ${params.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };

  const threadByCommentId =
    params.threadByCommentId !== undefined
      ? params.threadByCommentId
      : await fetchThreadResolutionByCommentId({
          token: params.token,
          repoOwner: params.repoOwner,
          repoName: params.repoName,
          prNumber: params.prNumber,
          botLogin: params.botLogin,
        }).catch(() => null);
  // Unknown thread state (GraphQL failed/rate-limited): do not post "Addressed"
  // replies blindly; leave everything for the next review.
  if (!threadByCommentId) return;

  const repliedThreads = new Set<string>();
  for (const comment of addressed) {
    const thread = threadByCommentId.get(comment.id);
    // A missing/incomplete GraphQL mapping is not evidence of an open thread.
    if (!thread || thread.isResolved) continue;
    // Already annotated on an earlier review: never reply twice (threads stay
    // open, so the resolved check alone would repeat this on every review).
    if (thread.hasAddressedReply) continue;
    if (repliedThreads.has(thread.threadId)) continue;
    const replyRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/comments/${comment.id}/replies`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          body: buildReviewThreadFollowUp(params.headSha),
        }),
        signal: AbortSignal.timeout(15_000),
      },
    ).catch(() => null);
    // Leave the thread open if the note could not be posted; it will be
    // retried on the next review rather than closing silently.
    if (!replyRes?.ok) continue;
    repliedThreads.add(thread.threadId);
    // Do not auto-resolve: an outdated line only means the code shifted, not
    // that the finding was fixed. The reply explicitly says it was not
    // independently verified; a human closes the thread after confirming.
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
    summary ? sanitizeBotText(summary) : "Review completed.",
  ];

  if (findings.length > 0) {
    lines.push("", "#### Findings");
    findings.forEach((f, idx) => {
      // File paths are PR-controlled text; strip characters that could break
      // out of the markdown code span (backticks, newlines).
      const safeFile = f.file?.replace(/[`\r\n]/g, "");
      const loc = safeFile
        ? ` \`${safeFile}${f.line ? `:${f.line}` : ""}\``
        : "";
      const severity = `**[${f.severity.toUpperCase()}]**`;
      const safeTitle = sanitizeBotText(f.title);
      if (inlineRenderedIdx.has(idx)) {
        lines.push(`${idx + 1}. ${severity} ${safeTitle}${loc}`);
      } else {
        lines.push(
          `${idx + 1}. ${severity} **${safeTitle}**${loc} — [Fix this in Entry →](${`${fixUrl}&findingIndex=${idx}`})`,
        );
        if (f.description) lines.push(`   ${sanitizeBotText(f.description)}`);
        if (f.suggestion)
          lines.push(`   *Suggestion:* ${sanitizeBotText(f.suggestion)}`);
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

/** Reconcile a previous remote publication of this run before any retry.
 * Only trust the bot's own final marker. An incomplete scan fails closed. */
async function scanBotPosts(params: {
  token: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  botLogin: string;
  marker: string;
  custom: boolean;
}): Promise<{
  count: number;
  complete: boolean;
  post?: { reviewId: string; commentUrl?: string; remoteState?: string };
}> {
  const owner = encodeURIComponent(params.repoOwner);
  const repo = encodeURIComponent(params.repoName);
  const path = params.custom
    ? `issues/${params.prNumber}/comments`
    : `pulls/${params.prNumber}/reviews`;
  let count = 0;
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/${path}?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${params.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15000),
      },
    ).catch(() => null);
    if (!res?.ok) return { count, complete: false };
    const rows = (await res.json().catch(() => null)) as Array<{
      user?: { login?: string };
      id?: number;
      html_url?: string;
      body?: string;
      state?: string;
    }> | null;
    if (!Array.isArray(rows)) return { count, complete: false };
    for (const row of rows) {
      if (row.user?.login?.toLowerCase() !== params.botLogin) continue;
      count++;
      if (
        typeof row.id === "number" &&
        row.body?.trimEnd().endsWith(params.marker)
      ) {
        return {
          count,
          complete: true,
          post: {
            reviewId: String(row.id),
            commentUrl: row.html_url,
            remoteState: row.state,
          },
        };
      }
    }
    if (rows.length < 100) return { count, complete: true };
  }
  return { count, complete: false };
}

/**
 * Best-effort per-PR posting lease using a short-lived row lease (not a
 * session advisory lock, which can leak across pooled connections).
 *
 * - The lease row stores an owner token; release deletes only if owner matches
 *   so a stale holder cannot delete a lease another run has stolen.
 * - The table is created once per process (not per request).
 * - Missing DB configuration and real DB failures both fail closed.
 */
let leaseTableReady: Promise<void> | null = null;
function ensureLeaseTable(): Promise<void> {
  if (!leaseTableReady) {
    leaseTableReady = (async () => {
      const { db } = await import("@/lib/db/client");
      const { sql } = await import("drizzle-orm");
      try {
        await db.execute(sql`
          create table if not exists review_post_leases (
            key text primary key,
            expires_at timestamptz not null,
            owner text not null
          )
        `);
      } catch (err) {
        // Do NOT cache a failed setup: it would disable inline comments for
        // the rest of the process lifetime. Reset so the next call retries.
        leaseTableReady = null;
        const errObj =
          typeof err === "object" && err !== null
            ? (err as { code?: unknown; cause?: { code?: unknown } })
            : null;
        const code = String(errObj?.code ?? errObj?.cause?.code ?? "");
        const message = err instanceof Error ? err.message : String(err);
        // Concurrent first-time CREATE TABLE race: Postgres can raise 42P07
        // (duplicate_table) or 23505 (unique_violation on pg_type_typname_nsp_index).
        if (
          code !== "42P07" &&
          code !== "23505" &&
          !/already exists/i.test(message)
        ) {
          throw err;
        }
      }
    })();
  }
  return leaseTableReady;
}

const LEASE_PRUNE_INTERVAL_MS = 10 * 60_000;
let lastLeasePruneAt = 0;

async function acquirePostingLease(key: string): Promise<{
  acquired: boolean;
  unavailable?: boolean;
  refresh: () => Promise<boolean>;
  release: () => Promise<void>;
}> {
  if (!process.env.POSTGRES_URL) {
    return {
      acquired: false,
      unavailable: true,
      refresh: async () => false,
      release: async () => {},
    };
  }
  const owner = crypto.randomUUID();
  try {
    await ensureLeaseTable();
    const { db } = await import("@/lib/db/client");
    const { sql } = await import("drizzle-orm");
    const claimed = (await db.execute(sql`
      insert into review_post_leases (key, expires_at, owner)
      values (${key}, now() + interval '180 seconds', ${owner})
      on conflict (key) do update
        set expires_at = excluded.expires_at, owner = excluded.owner
        where review_post_leases.expires_at < now()
      returning key
    `)) as Array<{ key?: string }>;
    const nowMs = Date.now();
    if (nowMs - lastLeasePruneAt >= LEASE_PRUNE_INTERVAL_MS) {
      lastLeasePruneAt = nowMs;
      // Fire-and-forget cleanup so crashed runs do not accumulate expired rows.
      void db
        .execute(sql`delete from review_post_leases where expires_at < now()`)
        .catch(() => {
          lastLeasePruneAt = 0;
        });
    }
    const acquired = Array.isArray(claimed) && claimed.length > 0;
    return {
      acquired,
      refresh: async () => {
        if (!acquired) return false;
        const updated = (await db
          .execute(
            sql`update review_post_leases set expires_at = now() + interval '180 seconds' where key = ${key} and owner = ${owner} and expires_at > now() returning key`,
          )
          .catch(() => [])) as Array<{ key?: string }>;
        return Array.isArray(updated) && updated.length > 0;
      },
      release: async () => {
        await db
          .execute(
            sql`delete from review_post_leases where key = ${key} and owner = ${owner}`,
          )
          .catch(() => {});
      },
    };
  } catch (err) {
    // Real DB error: fail closed (acquired:false) so structured PR reviews
    // skip posting rather than risk duplicate reviews or thread replies.
    console.warn(
      "[automations/finalize] Posting lease failed; skipping structured review post for this run",
      err instanceof Error ? err.message : err,
    );
    return {
      acquired: false,
      unavailable: true,
      refresh: async () => false,
      release: async () => {},
    };
  }
}

/** Escape markdown-hostile runs in LLM-provided text used in bot comments.
 * Strips raw HTML, autolinks and emphasis-closing ** so the header always
 * round-trips and no arbitrary links/HTML are injected into a trusted bot
 * comment. */
export function sanitizeBotText(text: string): string {
  return (text ?? "")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/\*\*/g, "*")
    .replace(/\]\(/g, "] (")
    .replace(/`/g, "'")
    .trim();
}

export function isInlineValidationError(detail: unknown): boolean {
  if (
    !detail ||
    typeof detail !== "object" ||
    !("errors" in detail) ||
    !Array.isArray(detail.errors)
  )
    return false;
  return detail.errors.some((error: unknown) => {
    if (!error || typeof error !== "object") return false;
    const field = "field" in error ? error.field : undefined;
    const message = "message" in error ? error.message : undefined;
    return (
      (typeof field === "string" &&
        /(?:^|\.)(?:line|position|path|side)$/i.test(field)) ||
      (typeof message === "string" &&
        /(?:line|position).*(?:diff|invalid|must|could not)/i.test(message))
    );
  });
}

const BASE_APPROVAL_WITHHELD =
  "Approval withheld: the pull request base changed or could not be verified immediately before publication. Review the current base before approval.";

async function postGithubReviewOrComment(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
  verifiedBaseSha?: string;
  chatId: string;
  prReviewRunId: string;
  isMentionCustomTask: boolean;
  verdict: "approve" | "comment" | "request_changes";
  summary: string;
  findings: PrReviewFinding[];
  confidence?: number | null;
  structured?: boolean;
  mentionReply?: string;
  refreshRunLease: () => Promise<boolean>;
}): Promise<{
  reviewId?: string;
  commentUrl?: string;
  approvalWithheld?: boolean;
}> {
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

  // Serialize posting per repo+PR. Different commits must share one lock:
  // overlapping reviews for the same PR (rapid pushes, or a mention racing an
  // auto review) all read the same pre-post snapshot, so splitting the lock by
  // commit would let both POST duplicate findings. Wait up to ~10s for the
  // holder to finish before giving up.
  const leaseKey = `pr-review-post:${params.repoOwner.toLowerCase()}/${params.repoName.toLowerCase()}#${params.prNumber}`;
  let lease = await acquirePostingLease(leaseKey);
  for (let attempt = 0; !lease.acquired && attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    lease = await acquirePostingLease(leaseKey);
  }
  try {
    if (!lease.acquired) {
      // Another run holds the posting lease for this PR (or lease acquisition
      // failed closed after retries). That run is responsible for posting the
      // review; skip posting a duplicate here. Token is revoked in finally.
      console.warn(
        "[automations/finalize] Posting lease held by another run; skipping duplicate review and thread replies",
        {
          repoOwner: params.repoOwner,
          repoName: params.repoName,
          prNumber: params.prNumber,
        },
      );
      return {};
    }
    const latestRun = await getPrReviewRunById(params.prReviewRunId);
    if (
      !latestRun ||
      (latestRun.status !== "queued" && latestRun.status !== "running")
    )
      return {};
    const botLogin = `${(
      process.env.NEXT_PUBLIC_GITHUB_APP_SLUG || "entry-agents"
    )
      .trim()
      .toLowerCase()}[bot]`;
    const marker = `<!-- entry-review-run:${params.prReviewRunId} -->`;
    const custom = params.isMentionCustomTask || params.headSha === "issue";
    const scan = await scanBotPosts({
      token: tokenInfo.token,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
      prNumber: params.prNumber,
      botLogin,
      marker,
      custom,
    });
    if (scan.post)
      return {
        ...scan.post,
        ...(params.verdict === "approve" && scan.post.remoteState !== "APPROVED"
          ? { approvalWithheld: true }
          : {}),
      };
    if (!scan.complete) return {};

    const mayPublish = async () => {
      const current = await getPrReviewRunById(params.prReviewRunId);
      return Boolean(
        current &&
        (current.status === "queued" || current.status === "running") &&
        (await lease.refresh().catch(() => false)) &&
        (await params.refreshRunLease().catch(() => false)),
      );
    };

    // For custom "@entry-agents <anything>" mentions on PRs or Issues, post a clean issue comment reply
    if (params.isMentionCustomTask || params.headSha === "issue") {
      if (!params.mentionReply || !(await mayPublish())) return {};
      const commentBody = [
        params.mentionReply,
        "",
        "---",
        `[Open in Entry →](${chatUrl})`,
        "",
        marker,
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

    // Structured Pull Request Review. A verdict for an old or unknown SHA
    // must not be published as a review of a newer revision.
    // Findings anchored to file+line get their detail in an INLINE review
    // comment; the body keeps a compact index for them. Everything else
    // (unanchored, or anchored but already posted earlier and therefore not
    // re-posted) keeps full detail + Fix link in the body so nothing is lost.
    const existingScan = await fetchExistingBotInlineComments({
      token: tokenInfo.token,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
      prNumber: params.prNumber,
      botLogin,
    });
    const existingInline = existingScan.comments;
    // Thread resolution state: a resolved thread must no longer suppress a
    // new inline comment for the same finding (fixed then reintroduced). When
    // GraphQL fails (null) fail OPEN: no thread-based suppression at all, so a
    // fixed-then-reintroduced finding is never silently swallowed.
    const threadState = await fetchThreadResolutionByCommentId({
      token: tokenInfo.token,
      repoOwner: params.repoOwner,
      repoName: params.repoName,
      prNumber: params.prNumber,
      botLogin,
    }).catch(() => null);
    const dedupeExisting = threadState
      ? existingInline.filter((c) => threadState.get(c.id)?.isResolved !== true)
      : // GraphQL unavailable: fail open on outdated comments (their line may
        // have shifted; only current-line comments can safely suppress).
        existingInline.filter((c) => !c.outdated);

    // Idempotency guard: two near-simultaneous deliveries for the same PR
    // must not both post the same review. The per-PR row lease serializes
    // posting; when it is unavailable this run returns early above without
    // posting (the holder posts), so only the lease holder reaches here.
    const inlineComments: Array<{
      path: string;
      line: number;
      side: "RIGHT";
      body: string;
    }> = [];
    const inlineRenderedIdx = new Set<number>();
    const seenThisReview = new Set<string>();
    for (const [idx, f] of params.findings.entries()) {
      if (!f.file || typeof f.line !== "number") continue;
      // Incomplete scan: don't risk re-posting duplicates — keep full detail
      // in the body instead of inlines.
      if (!existingScan.complete) continue;
      const key = findingKey(
        f.file,
        f.line,
        f.severity,
        f.title,
        f.description,
      );
      // Already commented on a past review (same line, or shifted/outdated).
      if (dedupeExisting.some((c) => existingCommentMatchesFinding(c, f))) {
        continue;
      }
      // Same-review duplicate titles at the same path+line would produce one
      // key for two distinct findings; only the first is posted inline, the
      // rest stay in the body with full detail (disambiguated, never dropped).
      if (seenThisReview.has(key)) continue;
      seenThisReview.add(key);
      inlineRenderedIdx.add(idx);
      inlineComments.push({
        path: f.file,
        line: f.line,
        side: "RIGHT",
        body: [
          `**[${f.severity.toUpperCase()}] ${sanitizeBotText(f.title)}**`,
          "",
          ...(f.description ? [sanitizeBotText(f.description)] : []),
          ...(f.suggestion
            ? ["", `*Suggestion:* ${sanitizeBotText(f.suggestion)}`]
            : []),
          "",
          `[Fix this in Entry →](${`${fixUrl}&findingIndex=${idx}`})`,
        ].join("\n"),
      });
    }

    let approvalWithheld = false;
    const publicationVerdict = () =>
      approvalWithheld ? "comment" : params.verdict;
    const publicationSummary = () =>
      approvalWithheld ? BASE_APPROVAL_WITHHELD : params.summary;
    const verdictBadge = () =>
      publicationVerdict() === "approve"
        ? "Approved"
        : publicationVerdict() === "request_changes"
          ? "Changes Requested"
          : "Comment";
    const ghEvent = () =>
      publicationVerdict() === "approve"
        ? "APPROVE"
        : publicationVerdict() === "request_changes"
          ? "REQUEST_CHANGES"
          : "COMMENT";

    // Build body lines; `inlineRenderedIdx` shrinks to empty on a
    // summary-only retry so the body becomes self-sufficient again.
    // Greptile-style footer: how many times this PR has been reviewed.
    const reviewCounter = scan.count + 1;

    const makeLines = (inlineIdx: Set<number>) =>
      buildReviewBodyLines({
        verdictBadge: verdictBadge(),
        confidence:
          approvalWithheld && params.confidence != null
            ? Math.min(params.confidence, 2)
            : params.confidence,
        summary: publicationSummary(),
        findings: params.findings,
        inlineRenderedIdx: inlineIdx,
        fixUrl,
        chatUrl,
        reviewCounter,
      });

    const postReview = async (
      comments: typeof inlineComments,
      inlineIdx: Set<number>,
    ) => {
      const latest = await getReviewPullRequest({
        token: tokenInfo.token,
        repoOwner: params.repoOwner,
        repoName: params.repoName,
        prNumber: params.prNumber,
      });
      if (latest?.sha !== params.headSha || !(await mayPublish())) {
        return new Response(null, { status: 409 });
      }
      if (
        params.verdict === "approve" &&
        (!params.verifiedBaseSha || latest.baseSha !== params.verifiedBaseSha)
      ) {
        approvalWithheld = true;
      }
      return fetch(
        `https://api.github.com/repos/${owner}/${repo}/pulls/${params.prNumber}/reviews`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            commit_id: params.headSha,
            body: [...makeLines(inlineIdx), "", marker].join("\n"),
            event: ghEvent(),
            ...(comments.length > 0 ? { comments } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
        },
      );
    };

    // Refresh the lease right before the POST. If the lease was lost (another
    // run stole it, or the DB errored), abort posting entirely: falling through
    // to a summary-only POST would race the new holder and duplicate the review.
    const leaseHeld = await lease.refresh().catch(() => false);
    if (!leaseHeld) {
      console.warn(
        "[automations/finalize] Posting lease lost before review POST; aborting post",
        {
          repoOwner: params.repoOwner,
          repoName: params.repoName,
          prNumber: params.prNumber,
        },
      );
      return {};
    }

    // Attempt PR review API with inline comments; if GitHub rejects a line
    // (stale/outside diff), retry summary-only WITH FULL DETAIL in the body.
    let reviewRes = await postReview(inlineComments, inlineRenderedIdx);
    if (reviewRes.status === 422 && inlineComments.length > 0) {
      const detail = await reviewRes
        .clone()
        .json()
        .catch(() => null);
      // 422 may mean spam/rate limits, not necessarily an invalid anchor.
      // Retry only when GitHub explicitly identifies an invalid line/comment.
      if (
        isInlineValidationError(detail) &&
        (await lease.refresh().catch(() => false))
      ) {
        reviewRes = await postReview([], new Set<number>());
      }
    }

    if (reviewRes.ok) {
      // Lifecycle: factual non-resolution notices on outdated threads (no auto-resolve).
      await resolveAddressedThreads({
        token: tokenInfo.token,
        repoOwner: params.repoOwner,
        repoName: params.repoName,
        prNumber: params.prNumber,
        headSha: params.headSha,
        botLogin,
        existing: existingInline,
        currentFindings: params.findings,
        structured: params.structured === true,
        verdict: publicationVerdict(),
        threadByCommentId: threadState,
      }).catch(() => {});

      const data = (await reviewRes.json()) as {
        id?: number;
        html_url?: string;
      };
      return {
        reviewId: data.id ? String(data.id) : undefined,
        commentUrl: data.html_url,
        ...(approvalWithheld ? { approvalWithheld: true } : {}),
      };
    }

    return approvalWithheld ? { approvalWithheld: true } : {};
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
  reviewCoverageEvidence?: ReturnType<typeof collectReviewCoverageEvidence>;
  automationRunId?: string;
  automationId?: string;
  prReviewRunId?: string;
  isMentionCustomTask?: boolean;
  chatId: string;
  userId: string;
  workflowStatus: "completed" | "failed" | "aborted";
  assistantText: string;
  automationReportedFailure?: boolean;
  errorMessage?: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}): Promise<void> {
  // 1. Finalize Automation Run
  if (params.automationRunId && params.automationId) {
    const automationRunId = params.automationRunId;
    const existingRun = await retryManagedRunLookup(() =>
      getAutomationRunById(automationRunId),
    );
    if (
      existingRun &&
      (existingRun.status === "queued" || existingRun.status === "running")
    ) {
      const { status, summary, errorMessage } = classifyAutomationOutcome(
        params.workflowStatus,
        params.assistantText,
        params.errorMessage,
        params.automationReportedFailure === true,
      );
      const result = await finalizeAutomationRunRecord({
        runId: params.automationRunId,
        automationId: params.automationId,
        status,
        summary,
        errorMessage,
        costUsd: params.costUsd,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        durationMs: params.durationMs,
      });

      if (!result.run) return; // Another finalizer or cancellation won the state transition.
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
            errorSummary: errorMessage || "Automation run failed.",
            autoPaused: result.autoPaused,
          }).catch(() => {});
        }
      }
    }
  }

  // 2. Finalize PR Review / @entry-agents Bot Run
  if (params.prReviewRunId) {
    const prReviewRunId = params.prReviewRunId;
    const existingReview = await retryManagedRunLookup(() =>
      getPrReviewRunById(prReviewRunId),
    );
    if (
      existingReview &&
      (existingReview.status === "queued" ||
        existingReview.status === "running")
    ) {
      if (params.workflowStatus === "aborted") {
        await finalizePrReviewRunRecord({
          runId: params.prReviewRunId,
          onlyIfActive: true,
          status: "cancelled",
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });
        return;
      }

      if (params.workflowStatus === "failed") {
        await finalizePrReviewRunRecord({
          runId: params.prReviewRunId,
          onlyIfActive: true,
          status: "failed",
          errorMessage: params.errorMessage ?? "PR review run failed.",
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });
        return;
      }

      const isCustom =
        Boolean(params.isMentionCustomTask) ||
        existingReview.headSha === "issue";
      const mentionReply = isCustom
        ? extractMentionReply(params.assistantText)
        : null;
      const verifiedBaseSha = isCustom
        ? null
        : verifiedReviewCoverageBaseSha(
            params.reviewCoverageEvidence ?? [],
            existingReview,
          );
      const extracted = isCustom
        ? {
            verdict: "comment" as const,
            summary: mentionReply ?? "",
            findings: [],
            confidence: null,
            isStructuredReview: false,
          }
        : extractPrReviewPayload(
            params.assistantText,
            Boolean(verifiedBaseSha),
            { recoverTerminalComment: true },
          );
      if (isCustom ? !mentionReply : !extracted.isStructuredReview) {
        await finalizePrReviewRunRecord({
          runId: existingReview.id,
          onlyIfActive: true,
          status: "failed",
          errorMessage:
            "No valid final publishable review output. Nothing was posted to GitHub.",
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });
        return;
      }

      // Per-run lease covers the external publication and DB completion.
      // A duplicate finalizer must never mark an in-flight or completed run failed.
      const runLease = await acquirePostingLease(
        `pr-review-finalize:${existingReview.id}`,
      );
      if (!runLease.acquired) {
        if (runLease.unavailable) {
          await finalizePrReviewRunRecord({
            runId: existingReview.id,
            onlyIfActive: true,
            status: "failed",
            errorMessage: "Review publication lock unavailable.",
            costUsd: params.costUsd,
            durationMs: params.durationMs,
          });
        }
        return;
      }
      try {
        const current = await getPrReviewRunById(existingReview.id);
        if (
          !current ||
          (current.status !== "queued" && current.status !== "running")
        )
          return;
        const posted = await postGithubReviewOrComment({
          userId: params.userId,
          repoOwner: existingReview.repoOwner,
          repoName: existingReview.repoName,
          prNumber: existingReview.prNumber,
          headSha: existingReview.headSha,
          ...(verifiedBaseSha ? { verifiedBaseSha } : {}),
          chatId: params.chatId,
          prReviewRunId: existingReview.id,
          isMentionCustomTask: isCustom,
          verdict: extracted.verdict,
          summary: extracted.summary,
          findings: extracted.findings,
          confidence: extracted.confidence,
          structured: extracted.isStructuredReview,
          refreshRunLease: runLease.refresh,
          ...(mentionReply ? { mentionReply } : {}),
        });

        // A stale lease holder must not overwrite a newer finalizer.
        if (!(await runLease.refresh().catch(() => false))) return;
        const finalVerdict = posted.approvalWithheld
          ? "comment"
          : extracted.verdict;
        const finalSummary = posted.approvalWithheld
          ? BASE_APPROVAL_WITHHELD
          : extracted.summary;
        const committed = await finalizePrReviewRunRecord({
          runId: existingReview.id,
          onlyIfActive: true,
          status: posted.reviewId ? "completed" : "failed",
          ...(!posted.reviewId
            ? {
                errorMessage:
                  "GitHub publication could not be confirmed. Review retained in Entry.",
              }
            : {}),
          verdict: finalVerdict,
          summary: finalSummary,
          findings: extracted.findings,
          githubReviewId: posted.reviewId ?? null,
          githubCommentUrl: posted.commentUrl ?? null,
          costUsd: params.costUsd,
          durationMs: params.durationMs,
        });

        if (!committed) return;
        const cfg = await getRepoReviewConfig(
          params.userId,
          existingReview.repoOwner,
          existingReview.repoName,
        ).catch(() => undefined);

        if (posted.reviewId && cfg?.notifyEmail !== false) {
          await sendPrReviewCompletedEmail({
            userId: params.userId,
            prReviewRunId: existingReview.id,
            repoFullName: `${existingReview.repoOwner}/${existingReview.repoName}`,
            prNumber: existingReview.prNumber,
            prTitle: existingReview.prTitle,
            verdict: finalVerdict,
            findingsCount: extracted.findings.length,
            summary: finalSummary,
            chatId: params.chatId,
          }).catch(() => {});
        }
      } finally {
        await runLease.release().catch(() => {});
      }
    }
  }
}
