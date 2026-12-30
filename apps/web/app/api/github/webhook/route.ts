import { createHmac, timingSafeEqual } from "crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  deleteInstallationByInstallationId,
  getInstallationsByInstallationId,
  updateInstallationsByInstallationId,
  upsertInstallation,
} from "@/lib/db/installations";
import { updateSession } from "@/lib/db/sessions";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { triggerPrReviewRun } from "@/lib/automations/runner";
import { getRepoReviewDispatchPolicy } from "@/lib/db/automations";
import { archiveSession } from "@/lib/sandbox/archive-session";
import { findUserIdByGitHubAccount } from "@/lib/db/users";
import { resolveEntryUsersForRepoInstallation } from "@/lib/github/installation-users";
import { canTriggerReview } from "@/lib/github/review-permission";

const installationWebhookSchema = z.object({
  action: z.string(),
  sender: z
    .object({
      login: z.string().optional(),
      type: z.string().optional(),
      id: z.number().optional(),
    })
    .optional(),
  installation: z.object({
    id: z.number(),
    repository_selection: z.enum(["all", "selected"]).optional(),
    html_url: z.string().url().nullable().optional(),
    account: z
      .object({
        login: z.string(),
        type: z.string(),
        id: z.number().optional(),
      })
      .optional(),
  }),
});

const pullRequestWebhookSchema = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }).optional(),
  sender: z
    .object({
      login: z.string().optional(),
      type: z.string().optional(),
    })
    .optional(),
  repository: z.object({
    name: z.string(),
    owner: z.object({
      login: z.string(),
    }),
  }),
  pull_request: z.object({
    number: z.number(),
    title: z.string().optional(),
    html_url: z.string().optional(),
    draft: z.boolean().optional(),
    merged: z.boolean().optional(),
    author_association: z.string().optional(),
    user: z.object({ login: z.string().optional() }).optional(),
    head: z
      .object({
        sha: z.string(),
        ref: z.string().optional(),
      })
      .optional(),
    base: z
      .object({
        ref: z.string().optional(),
      })
      .optional(),
  }),
});

const issueCommentWebhookSchema = z.object({
  action: z.string(),
  installation: z
    .object({
      id: z.number(),
    })
    .optional(),
  sender: z
    .object({
      login: z.string().optional(),
      type: z.string().optional(),
    })
    .optional(),
  repository: z.object({
    name: z.string(),
    owner: z.object({
      login: z.string(),
    }),
  }),
  issue: z.object({
    number: z.number(),
    title: z.string().optional(),
    html_url: z.string().optional(),
    pull_request: z.unknown().optional(),
  }),
  comment: z.object({
    body: z.string(),
    author_association: z.string().optional(),
  }),
});

const pullRequestReviewCommentWebhookSchema = z.object({
  action: z.string(),
  installation: z
    .object({
      id: z.number(),
    })
    .optional(),
  sender: z
    .object({
      login: z.string().optional(),
      type: z.string().optional(),
    })
    .optional(),
  repository: z.object({
    name: z.string(),
    owner: z.object({
      login: z.string(),
    }),
  }),
  pull_request: z.object({
    number: z.number(),
    title: z.string().optional(),
    html_url: z.string().optional(),
    head: z
      .object({
        sha: z.string().optional(),
        ref: z.string().optional(),
      })
      .optional(),
    base: z
      .object({
        ref: z.string().optional(),
      })
      .optional(),
  }),
  comment: z.object({
    body: z.string(),
    author_association: z.string().optional(),
    path: z.string().optional(),
    line: z.number().nullable().optional(),
    diff_hunk: z.string().optional(),
  }),
});

// The ONLY mention that triggers our bot. The GitHub App slug is
// "entry-agents" (github.com/apps/entry-agents); its bot login is
// "entry-agents[bot]". "@entry" is NOT our bot (it belongs to a different
// account/app) and must never trigger a run — it previously also caused a
// bug where "@entry-agents …" matched the "@entry" prefix and forwarded
// "-agents …" as the instruction.
const BOT_MENTION_SLUG = "entry-agents";

function extractBotMentionInstruction(body: string): string | null {
  // Strict by design: match only @entry-agents (optionally followed by the
  // "[bot]" suffix GitHub autocomplete inserts), configured env slug
  // override included — never a bare "@entry" or any other slug. The
  // trailing lookahead requires a real boundary after the slug (and
  // optional [bot]) so @entry-agentsx / @entry-bot / emails never match,
  // and so the instruction never starts with a leftover fragment.
  const envSlug = (process.env.NEXT_PUBLIC_GITHUB_APP_SLUG || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "");
  const slugs = Array.from(
    new Set([BOT_MENTION_SLUG, envSlug].filter(Boolean)),
  ).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?:^|[\\s(])@(?:${slugs.join("|")})(?:\\[bot\\])?(?=$|[\\s\\.,:;!?])(.*)`,
    "is",
  );
  const match = body.match(pattern);
  if (!match) return null;
  return (match[1] ?? "").trim();
}

/**
 * Who should own an automated review/comment for a repo?
 *
 * 1. Explicit repo_review_configs rows (handled by callers).
 * 2. github_installations rows for this installation, if any.
 * 3. Otherwise the repo's collaborators, mapped to Entry users through the
 *    installation token — this is what makes zero-config work when the
 *    installation belongs to a GitHub account with no Entry account
 *    (e.g. `entryagents`, while `thirdbase1` is the Entry user and
 *    collaborator). Survives GitHub installation sync pruning DB rows.
 */
async function resolveRepoReviewUserIds(params: {
  installationId?: number;
  repoOwner: string;
  repoName: string;
}): Promise<string[]> {
  const { installationId, repoOwner, repoName } = params;
  if (!installationId) return [];
  const installations = await getInstallationsByInstallationId(installationId);
  if (installations.length > 0) {
    return [...new Set(installations.map((i) => i.userId))];
  }
  return resolveEntryUsersForRepoInstallation({
    installationId,
    repoOwner,
    repoName,
  });
}

async function handleIssueCommentWebhook(
  payload: z.infer<typeof issueCommentWebhookSchema>,
): Promise<Response> {
  if (payload.action !== "created") {
    return Response.json({ ok: true, ignored: true, action: payload.action });
  }
  if (
    payload.sender?.type === "Bot" ||
    payload.sender?.login?.endsWith("[bot]")
  ) {
    return Response.json({ ok: true, ignored: true, reason: "bot-sender" });
  }

  const instruction = extractBotMentionInstruction(payload.comment.body);
  if (instruction === null) {
    return Response.json({ ok: true, ignored: true, reason: "no-mention" });
  }

  const repoOwner = payload.repository.owner.login;
  const repoName = payload.repository.name;

  // Cheap DB lookups first: if nothing can be triggered for this repo, do not
  // burn a token mint + GitHub API call on the permission gate.
  const { configs, caseAlias } = await getRepoReviewDispatchPolicy(
    repoOwner,
    repoName,
  );
  if (caseAlias) {
    return Response.json({
      ok: true,
      event: "issue_comment",
      triggered: 0,
      reason: "review-config-case-ambiguous",
    });
  }
  const mentionConfigs = configs.filter((c) => c.triggerOnMention);
  const isPr = Boolean(payload.issue.pull_request);

  const hasMentionOwner = mentionConfigs.length > 0;
  const hasInstallationFallback =
    configs.length === 0 && Boolean(payload.installation?.id);
  if (!hasMentionOwner && !hasInstallationFallback) {
    return Response.json({
      ok: true,
      event: "issue_comment",
      triggered: 0,
      reason:
        configs.length > 0 ? "mentions-disabled" : "no-repo-mention-config",
    });
  }

  // Permission gate: a mention from a stranger on a public repo must not
  // spend the installation owner's credits or post unsolicited reviews.
  const permitted = await canTriggerReview({
    installationId: payload.installation?.id ?? null,
    repoOwner,
    repoName,
    githubLogin: payload.sender?.login ?? null,
    authorAssociation: payload.comment.author_association ?? null,
  }).catch(() => false);
  if (!permitted) {
    return Response.json({
      ok: true,
      ignored: true,
      reason: "sender-not-permitted",
    });
  }
  let triggered = 0;

  if (mentionConfigs.length > 0) {
    for (const cfg of mentionConfigs) {
      const res = await triggerPrReviewRun({
        userId: cfg.userId,
        config: cfg,
        repoOwner,
        repoName,
        prNumber: payload.issue.number,
        prTitle: payload.issue.title ?? null,
        prUrl: payload.issue.html_url ?? null,
        headSha: isPr ? `mention-${Date.now()}` : "issue",
        triggerType: "pr_mention",
        customInstruction: instruction,
        isIssueOnly: !isPr,
      }).catch(() => ({ triggered: false }));
      if (res.triggered) triggered += 1;
    }
    return Response.json({ ok: true, event: "issue_comment", triggered });
  }

  if (configs.length > 0) {
    return Response.json({
      ok: true,
      event: "issue_comment",
      triggered: 0,
      reason: "mentions-disabled",
    });
  }

  if (payload.installation?.id) {
    const ownerIds = await resolveRepoReviewUserIds({
      installationId: payload.installation.id,
      repoOwner,
      repoName,
    });
    for (const userId of ownerIds) {
      const res = await triggerPrReviewRun({
        userId,
        config: null,
        repoOwner,
        repoName,
        prNumber: payload.issue.number,
        prTitle: payload.issue.title ?? null,
        prUrl: payload.issue.html_url ?? null,
        headSha: isPr ? `mention-${Date.now()}` : "issue",
        triggerType: "pr_mention",
        customInstruction: instruction,
        isIssueOnly: !isPr,
      }).catch(() => ({ triggered: false }));
      if (res.triggered) triggered += 1;
    }
    if (triggered > 0) {
      return Response.json({ ok: true, event: "issue_comment", triggered });
    }
  }

  return Response.json({
    ok: true,
    event: "issue_comment",
    triggered: 0,
    reason: "no-repo-mention-config",
  });
}

async function handlePullRequestReviewCommentWebhook(
  payload: z.infer<typeof pullRequestReviewCommentWebhookSchema>,
): Promise<Response> {
  if (payload.action !== "created") {
    return Response.json({ ok: true, ignored: true, action: payload.action });
  }
  if (
    payload.sender?.type === "Bot" ||
    payload.sender?.login?.endsWith("[bot]")
  ) {
    return Response.json({ ok: true, ignored: true, reason: "bot-sender" });
  }

  const instruction = extractBotMentionInstruction(payload.comment.body);
  if (instruction === null) {
    return Response.json({ ok: true, ignored: true, reason: "no-mention" });
  }

  const repoOwner = payload.repository.owner.login;
  const repoName = payload.repository.name;

  // Cheap config lookup first (matches handleIssueCommentWebhook): skip the
  // permission gate's token mint + API call when nothing can be triggered.
  const { configs, caseAlias } = await getRepoReviewDispatchPolicy(
    repoOwner,
    repoName,
  );
  if (caseAlias) {
    return Response.json({
      ok: true,
      event: "pull_request_review_comment",
      triggered: 0,
      reason: "review-config-case-ambiguous",
    });
  }
  const mentionConfigs = configs.filter((c) => c.triggerOnMention);
  if (
    mentionConfigs.length === 0 &&
    (configs.length > 0 || !payload.installation?.id)
  ) {
    return Response.json({
      ok: true,
      event: "pull_request_review_comment",
      triggered: 0,
      reason:
        configs.length > 0 ? "mentions-disabled" : "no-repo-mention-config",
    });
  }

  const permitted = await canTriggerReview({
    installationId: payload.installation?.id ?? null,
    repoOwner,
    repoName,
    githubLogin: payload.sender?.login ?? null,
    authorAssociation: payload.comment.author_association ?? null,
  }).catch(() => false);
  if (!permitted) {
    return Response.json({
      ok: true,
      ignored: true,
      reason: "sender-not-permitted",
    });
  }

  const fileContext = payload.comment.path
    ? `\n\nInline comment location: \`${payload.comment.path}${payload.comment.line ? `:${payload.comment.line}` : ""}\``
    : "";
  const hunkContext = payload.comment.diff_hunk
    ? `\n\`\`\`diff\n${payload.comment.diff_hunk.slice(0, 1200)}\n\`\`\``
    : "";
  const enrichedInstruction = `${instruction || "Review and explain this diff line"}${fileContext}${hunkContext}`;

  let triggered = 0;

  if (mentionConfigs.length > 0) {
    for (const cfg of mentionConfigs) {
      const res = await triggerPrReviewRun({
        userId: cfg.userId,
        config: cfg,
        repoOwner,
        repoName,
        prNumber: payload.pull_request.number,
        prTitle: payload.pull_request.title ?? null,
        prUrl: payload.pull_request.html_url ?? null,
        headSha:
          payload.pull_request.head?.sha || `review-comment-${Date.now()}`,
        headBranch: payload.pull_request.head?.ref ?? null,
        baseBranch: payload.pull_request.base?.ref ?? null,
        triggerType: "pr_mention",
        customInstruction: enrichedInstruction,
        isIssueOnly: false,
      }).catch(() => ({ triggered: false }));
      if (res.triggered) triggered += 1;
    }
    return Response.json({
      ok: true,
      event: "pull_request_review_comment",
      triggered,
    });
  }

  if (configs.length === 0 && payload.installation?.id) {
    const ownerIds = await resolveRepoReviewUserIds({
      installationId: payload.installation.id,
      repoOwner,
      repoName,
    });
    for (const userId of ownerIds) {
      const res = await triggerPrReviewRun({
        userId,
        config: null,
        repoOwner,
        repoName,
        prNumber: payload.pull_request.number,
        prTitle: payload.pull_request.title ?? null,
        prUrl: payload.pull_request.html_url ?? null,
        headSha:
          payload.pull_request.head?.sha || `review-comment-${Date.now()}`,
        headBranch: payload.pull_request.head?.ref ?? null,
        baseBranch: payload.pull_request.base?.ref ?? null,
        triggerType: "pr_mention",
        customInstruction: enrichedInstruction,
        isIssueOnly: false,
      }).catch(() => ({ triggered: false }));
      if (res.triggered) triggered += 1;
    }
  }

  return Response.json({
    ok: true,
    event: "pull_request_review_comment",
    triggered,
  });
}

function normalizeAccountType(type: string): "User" | "Organization" {
  return type === "Organization" ? "Organization" : "User";
}

function verifySignature(
  payload: string,
  signatureHeader: string,
  secret: string,
): boolean {
  const digest = createHmac("sha256", secret).update(payload).digest("hex");
  const expected = Buffer.from(`sha256=${digest}`);
  const provided = Buffer.from(signatureHeader);

  if (expected.length !== provided.length) {
    return false;
  }

  return timingSafeEqual(expected, provided);
}

async function handlePullRequestWebhook(
  payload: z.infer<typeof pullRequestWebhookSchema>,
): Promise<Response> {
  const action = payload.action;
  if (
    action === "opened" ||
    action === "synchronize" ||
    action === "ready_for_review"
  ) {
    const repoOwner = payload.repository.owner.login;
    const repoName = payload.repository.name;
    const headSha = payload.pull_request.head?.sha;
    if (!headSha) {
      return Response.json({ ok: true, ignored: true, reason: "no-head-sha" });
    }
    const isBotSender =
      payload.sender?.type === "Bot" ||
      Boolean(payload.sender?.login?.endsWith("[bot]"));
    const { configs: allConfigs, caseAlias } =
      await getRepoReviewDispatchPolicy(repoOwner, repoName);
    if (caseAlias) {
      return Response.json({
        ok: true,
        event: "pull_request",
        reviewsTriggered: 0,
        reason: "review-config-case-ambiguous",
      });
    }
    const configs = allConfigs.filter((config) => config.enabled);
    // The signed delivery may address multiple independently authorized
    // payers. Report bounded outcomes, not their IDs, plans or raw errors.
    const reviewOutcomes = {
      triggered: 0,
      planUpgradeRequired: 0,
      billingUnavailable: 0,
      alreadyRunning: 0,
      startUnconfirmed: 0,
      notTriggered: 0,
      unknownErrors: 0,
    };
    const dispatchCandidate = async (
      request: Parameters<typeof triggerPrReviewRun>[0],
    ) => {
      try {
        const result = await triggerPrReviewRun(request);
        if (result.triggered) {
          reviewOutcomes.triggered++;
          return;
        }
        switch (result.code) {
          case "PLAN_UPGRADE_REQUIRED":
            reviewOutcomes.planUpgradeRequired++;
            break;
          case "BILLING_UNAVAILABLE":
            reviewOutcomes.billingUnavailable++;
            break;
          case "REVIEW_ALREADY_RUNNING":
            reviewOutcomes.alreadyRunning++;
            break;
          case "REVIEW_START_UNCONFIRMED":
            reviewOutcomes.startUnconfirmed++;
            break;
          default:
            // No extra claims: existing receipts, stale heads, permission
            // changes, insufficient credits etc. can all be non-triggered.
            reviewOutcomes.notTriggered++;
        }
      } catch {
        // An exception does not prove a start failed. Do not restart this
        // candidate, clear its claim, or infer anything about its receipt.
        // Continue independent candidates and return an unsuccessful
        // delivery status rather than silently acknowledging lost work.
        reviewOutcomes.unknownErrors++;
      }
    };

    if (isBotSender) {
      return Response.json({
        ok: true,
        event: "pull_request",
        action,
        reviewsTriggered: 0,
        reason: "bot-sender",
      });
    }

    // Skip draft PRs before any permission check (drafts are only reviewed
    // when a config opts in).
    const draftSkipped =
      payload.pull_request.draft === true &&
      !configs.some((cfg) => cfg.autoReviewDrafts);
    if (draftSkipped) {
      return Response.json({
        ok: true,
        event: "pull_request",
        action,
        reviewsTriggered: 0,
        reason: "draft-pr",
      });
    }

    // Permission gate for auto reviews too: on a public repo a stranger who
    // opens/pushes a PR must not burn the installation owner's credits.
    // Gate on the acting sender; unless the sender IS the PR author, drop the
    // author's author_association so canTriggerReview runs the authoritative
    // permission check for the sender (e.g. a maintainer pushing to a
    // contributor's PR) instead of cheap-rejecting on the author's association.
    const authorLogin = payload.pull_request.user?.login ?? null;
    const senderLogin = payload.sender?.login ?? null;
    const actorIsAuthor = Boolean(
      authorLogin && senderLogin && authorLogin === senderLogin,
    );
    const permitted = await canTriggerReview({
      installationId: payload.installation?.id ?? null,
      repoOwner,
      repoName,
      githubLogin: senderLogin ?? authorLogin,
      authorAssociation: actorIsAuthor
        ? (payload.pull_request.author_association ?? null)
        : null,
    }).catch(() => false);
    if (!permitted) {
      return Response.json({
        ok: true,
        event: "pull_request",
        action,
        reviewsTriggered: 0,
        reason: "sender-not-permitted",
      });
    }

    for (const cfg of configs) {
      if (payload.pull_request.draft && !cfg.autoReviewDrafts) continue;
      await dispatchCandidate({
        userId: cfg.userId,
        config: cfg,
        repoOwner,
        repoName,
        prNumber: payload.pull_request.number,
        prTitle: payload.pull_request.title ?? null,
        prUrl: payload.pull_request.html_url ?? null,
        headSha,
        automaticAuthorization: {
          actorLogin: senderLogin ?? authorLogin ?? "",
          installationId: payload.installation?.id ?? 0,
        },
        headBranch: payload.pull_request.head?.ref ?? null,
        baseBranch: payload.pull_request.base?.ref ?? null,
        triggerType: action === "synchronize" ? "pr_synchronize" : "pr_opened",
      });
    }

    // Zero-config auto review: an installed GitHub App receives PR events for
    // every repository it covers. When no repo review config exists we still
    // review using the installation's users (the people who installed the
    // app), so opening a PR is reviewed with no tagging or UI setup. Drafts
    // are skipped unless a config opts in (above).
    if (
      allConfigs.length === 0 &&
      !payload.pull_request.draft &&
      payload.installation?.id
    ) {
      const ownerIds = await resolveRepoReviewUserIds({
        installationId: payload.installation.id,
        repoOwner,
        repoName,
      });
      for (const userId of ownerIds) {
        await dispatchCandidate({
          userId,
          config: null,
          repoOwner,
          repoName,
          prNumber: payload.pull_request.number,
          prTitle: payload.pull_request.title ?? null,
          prUrl: payload.pull_request.html_url ?? null,
          headSha,
          automaticAuthorization: {
            actorLogin: senderLogin ?? authorLogin ?? "",
            installationId: payload.installation?.id ?? 0,
          },
          headBranch: payload.pull_request.head?.ref ?? null,
          baseBranch: payload.pull_request.base?.ref ?? null,
          triggerType:
            action === "synchronize" ? "pr_synchronize" : "pr_opened",
        });
      }
    }

    const ok = reviewOutcomes.unknownErrors === 0;
    return Response.json(
      {
        ok,
        event: "pull_request",
        action,
        reviewsTriggered: reviewOutcomes.triggered,
        reviewOutcomes,
      },
      { status: ok ? 200 : 503 },
    );
  }

  if (action !== "closed" && action !== "reopened") {
    return Response.json({ ok: true, ignored: true, action });
  }

  const repoOwner = payload.repository.owner.login;
  const repoName = payload.repository.name;
  const prNumber = payload.pull_request.number;
  const prStatus =
    action === "closed"
      ? payload.pull_request.merged
        ? "merged"
        : "closed"
      : "open";

  const linkedSessions = await db.query.sessions.findMany({
    where: and(
      sql`lower(${sessions.repoOwner}) = ${repoOwner.toLowerCase()}`,
      sql`lower(${sessions.repoName}) = ${repoName.toLowerCase()}`,
      eq(sessions.prNumber, prNumber),
    ),
  });

  if (linkedSessions.length === 0) {
    return Response.json({
      ok: true,
      event: "pull_request",
      action,
      matchedSessions: 0,
      updatedSessions: 0,
      archivedSessions: 0,
    });
  }

  let updatedSessions = 0;
  let archivedSessions = 0;

  for (const sessionRecord of linkedSessions) {
    // Never archive an interactive workspace from a GitHub event. Closing
    // or merging its PR is not an instruction to stop its workspace/chat.
    // The explicit "Close and archive" action still archives via its PATCH.
    // Keep the existing managed-run archival on a *new* transition into
    // closed/merged. Without
    // this, a redelivered "closed" webhook (GitHub retries failed
    // deliveries, and delivery UI allows manual "Redeliver") for a PR
    // that's already recorded as closed/merged would silently flip an
    // intentionally-unarchived session straight back to archived, since
    // the old check only looked at the session's current status, not
    // whether this event actually changed anything. Comparing against the
    // previously stored prStatus makes the archive idempotent: once we've
    // recorded a given closure, repeat deliveries of that same event are
    // no-ops, while a genuine reopen-then-close cycle still archives again.
    const isNewClosure = sessionRecord.prStatus !== prStatus;
    const shouldArchive =
      action === "closed" &&
      (sessionRecord.kind === "pr_review" ||
        sessionRecord.kind === "automation") &&
      isNewClosure &&
      sessionRecord.status !== "archived";

    const updatePayload: Parameters<typeof updateSession>[1] = {};

    if (sessionRecord.prStatus !== prStatus) {
      updatePayload.prStatus = prStatus;
    }

    if (shouldArchive) {
      const archived = await archiveSession(sessionRecord.id, {
        currentSession: sessionRecord,
        update: updatePayload,
        logPrefix: "[GitHub webhook]",
      });

      if (archived.session) {
        updatedSessions += 1;
      }
      if (archived.archiveTriggered) {
        archivedSessions += 1;
      }
      continue;
    }

    if (Object.keys(updatePayload).length > 0) {
      const updated = await updateSession(sessionRecord.id, updatePayload);
      if (updated) {
        updatedSessions += 1;
      }
    }
  }

  return Response.json({
    ok: true,
    event: "pull_request",
    action,
    prStatus,
    matchedSessions: linkedSessions.length,
    updatedSessions,
    archivedSessions,
  });
}

export async function POST(req: Request): Promise<Response> {
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return Response.json(
      { error: "GITHUB_WEBHOOK_SECRET is not configured" },
      { status: 500 },
    );
  }

  const event = req.headers.get("x-github-event");
  const signature = req.headers.get("x-hub-signature-256");

  if (!event || !signature) {
    return Response.json({ error: "Missing webhook headers" }, { status: 400 });
  }

  const payloadText = await req.text();
  if (!verifySignature(payloadText, signature, webhookSecret)) {
    return Response.json(
      { error: "Invalid webhook signature" },
      { status: 401 },
    );
  }

  if (event === "ping") {
    return Response.json({ ok: true });
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(payloadText);
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  if (event === "pull_request") {
    const parsed = pullRequestWebhookSchema.safeParse(parsedPayload);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid webhook payload" },
        { status: 400 },
      );
    }

    return handlePullRequestWebhook(parsed.data);
  }

  if (event === "issue_comment") {
    const parsed = issueCommentWebhookSchema.safeParse(parsedPayload);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid webhook payload" },
        { status: 400 },
      );
    }

    return handleIssueCommentWebhook(parsed.data);
  }

  if (event === "pull_request_review_comment") {
    const parsed =
      pullRequestReviewCommentWebhookSchema.safeParse(parsedPayload);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid webhook payload" },
        { status: 400 },
      );
    }

    return handlePullRequestReviewCommentWebhook(parsed.data);
  }

  if (event !== "installation" && event !== "installation_repositories") {
    return Response.json({ ok: true, ignored: true, event });
  }

  const parsed = installationWebhookSchema.safeParse(parsedPayload);
  if (!parsed.success) {
    return Response.json({ error: "Invalid webhook payload" }, { status: 400 });
  }

  const installationId = parsed.data.installation.id;
  const repositorySelection = parsed.data.installation.repository_selection;
  const account = parsed.data.installation.account;
  const installationUrl = parsed.data.installation.html_url ?? null;

  if (event === "installation" && parsed.data.action === "deleted") {
    const deleted = await deleteInstallationByInstallationId(installationId);
    return Response.json({ ok: true, deleted });
  }

  const existing = await getInstallationsByInstallationId(installationId);

  // First-install path: no DB row exists yet. Resolve the installing user
  // from the GitHub account on the payload so the installation is recorded
  // even if the browser install callback never ran (e.g. app installed
  // directly from GitHub's App page or GitHub's setup redirect was skipped).
  // Without this row, zero-config @entry-agents mentions and auto PR reviews
  // silently no-op with "no-repo-mention-config".
  if (existing.length === 0 && account && repositorySelection) {
    // `sender` is the person who installed the app (e.g. installing on an org
    // or on the `entryagents` account from their own account). Prefer the
    // sender's Entry link, then fall back to the installation account owner.
    const sender = parsed.data.sender;
    let resolvedUserId = await findUserIdByGitHubAccount({
      githubUserId: sender?.id ?? null,
      githubLogin: sender?.login ?? null,
    }).catch(() => null);
    if (!resolvedUserId) {
      resolvedUserId = await findUserIdByGitHubAccount({
        githubUserId: account.id ?? null,
        githubLogin: account.login,
      }).catch(() => null);
    }
    if (resolvedUserId) {
      await upsertInstallation({
        userId: resolvedUserId,
        installationId,
        accountLogin: account.login,
        accountType: normalizeAccountType(account.type),
        repositorySelection,
        installationUrl,
      });
      return Response.json({
        ok: true,
        installed: true,
        userId: resolvedUserId,
      });
    }
    return Response.json({
      ok: true,
      installed: false,
      reason: "installer-not-linked",
    });
  }

  // full upsert when we have account info and existing rows to update
  if (existing.length > 0 && account) {
    for (const row of existing) {
      await upsertInstallation({
        userId: row.userId,
        installationId,
        accountLogin: account.login,
        accountType: normalizeAccountType(account.type),
        repositorySelection: repositorySelection ?? row.repositorySelection,
        installationUrl,
      });
    }

    return Response.json({ ok: true, updatedUsers: existing.length });
  }

  // partial update with whatever fields are available
  if (!repositorySelection && !installationUrl) {
    return Response.json({ ok: true, ignored: true, reason: "no-updates" });
  }

  const updated = await updateInstallationsByInstallationId(installationId, {
    ...(repositorySelection ? { repositorySelection } : {}),
    ...(installationUrl ? { installationUrl } : {}),
  });

  return Response.json({ ok: true, updatedUsers: updated });
}
