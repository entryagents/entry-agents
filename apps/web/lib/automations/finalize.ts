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
              (f) =>
                f &&
                typeof f === "object" &&
                typeof f.title === "string" &&
                f.title.replace(/\s+/g, " ").trim().length > 0,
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
        key: findingKey(
          row.path,
          line,
          header.severity,
          header.title,
          parseBotFindingDescription(row.body ?? ""),
        ),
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
 * Reply "Addressed in commit <sha>" to previously-posted inline comments whose
 * finding is no longer reported. Threads are intentionally NOT resolved:
 * an outdated line only means the code shifted, not that the finding was
 * fixed; a human closes the thread after confirming.
 * Best effort: never throws.
 */
/**
 * Pure predicate: which previously-posted bot comments are now considered
 * addressed and should have their thread resolved?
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

/** True when a prior bot "Addressed in <sha>" reply already exists. */
export function hasBotAddressedReply(
  comments: Array<{ author?: { login?: string } | null; body?: string }>,
  botLogin: string | undefined,
): boolean {
  if (!botLogin) return false;
  return comments.some(
    (c) =>
      c.author?.login === botLogin &&
      typeof c.body === "string" &&
      /^Addressed in [0-9a-f]{7,40}\b/i.test(c.body.trim()),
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

  const threadByCommentId = await fetchThreadResolutionByCommentId({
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
    // Already resolved: do not spam another "Addressed in" reply.
    if (thread?.isResolved) continue;
    // Already annotated on an earlier review: never reply twice (threads stay
    // open, so the resolved check alone would repeat this on every review).
    if (thread?.hasAddressedReply) continue;
    if (thread && repliedThreads.has(thread.threadId)) continue;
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
    if (thread) repliedThreads.add(thread.threadId);
    // Do not auto-resolve: an outdated line only means the code shifted, not
    // that the finding was fixed. The reply notes the commit; a human closes
    // the thread after confirming.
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
 * Best-effort per-PR posting lease using a short-lived row lease (not a
 * session advisory lock, which can leak across pooled connections).
 *
 * - The lease row stores an owner token; release deletes only if owner matches
 *   so a stale holder cannot delete a lease another run has stolen.
 * - The table is created once per process (not per request).
 * - Real DB errors are logged; only "no database configured" (local/tests)
 *   proceeds without a lease.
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
  refresh: () => Promise<boolean>;
  release: () => Promise<void>;
}> {
  if (!process.env.POSTGRES_URL) {
    return {
      acquired: true,
      refresh: async () => true,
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
            sql`update review_post_leases set expires_at = now() + interval '180 seconds' where key = ${key} and owner = ${owner} returning key`,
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

  // Serialize posting per repo+PR+commit: a review for a new commit must not
  // be dropped just because a review for an older commit is still posting.
  const commitScope = /^[0-9a-f]{7,40}$/i.test(params.headSha)
    ? params.headSha
    : "shared";
  const leaseKey = `pr-review-post:${params.repoOwner}/${params.repoName}#${params.prNumber}:${commitScope}`;
  let lease = await acquirePostingLease(leaseKey);
  // A competing run usually holds the lease only briefly; retry a few times
  // before giving up so a transient overlap does not silently drop a review.
  for (let attempt = 0; !lease.acquired && attempt < 4; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    lease = await acquirePostingLease(leaseKey);
  }
  try {
    if (
      !lease.acquired &&
      !params.isMentionCustomTask &&
      params.headSha !== "issue"
    ) {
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

    // Custom mention/issue replies are independent replies, not the single
    // structured review per commit, so they never abort on lease loss.
    const isCustomReply =
      params.isMentionCustomTask || params.headSha === "issue";
    // Refresh the lease right before the POST. If the lease was lost (another
    // run stole it, or the DB errored), abort posting entirely: falling through
    // to a summary-only POST would race the new holder and duplicate the review.
    const leaseHeld = isCustomReply
      ? true
      : await lease.refresh().catch(() => false);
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
    if (!reviewRes.ok && inlineComments.length > 0) {
      reviewRes = await postReview([], new Set<number>());
    }

    if (reviewRes.ok) {
      // Lifecycle: reply "Addressed in <sha>" on outdated threads (no auto-resolve).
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
        verdict: params.verdict,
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
