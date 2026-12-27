import type { WebAgentUIMessage } from "@/app/types";
import type { PrReviewRunRow, PrReviewFinding } from "@/lib/db/schema";
import {
  containsPrivateOutput,
  extractMentionReply,
  extractPrReviewPayload,
  extractReviewFinalText,
} from "@/lib/review/publishable-output";

export type ManagedReviewPublication = {
  runId: string;
  status: PrReviewRunRow["status"];
  verdict: PrReviewRunRow["verdict"];
  summary: string | null;
  findings: PrReviewFinding[];
  githubReviewId: string | null;
};

/** Only call with a server-owned, chat-scoped run row. Do not use model
 * output to infer whether GitHub received or accepted a review. */
export function reviewPublicationFromRun(
  run: Pick<
    PrReviewRunRow,
    "id" | "status" | "verdict" | "summary" | "findings" | "githubReviewId"
  >,
): ManagedReviewPublication {
  return {
    runId: run.id,
    status: run.status,
    verdict: run.verdict,
    summary: run.summary,
    findings: run.findings ?? [],
    githubReviewId: run.githubReviewId,
  };
}

export function isReviewPublicationPending(
  publication: ManagedReviewPublication | undefined,
): boolean {
  return (
    !publication ||
    publication.status === "queued" ||
    publication.status === "running"
  );
}

/** Only built on the server from an ownership-checked run row and its original
 * task message. The raw message remains in the actual history. */
export type ManagedChatPresentation = {
  kind: "automation" | "pr_review" | "github_mention";
  taskMessageId: string;
  sourceText: string;
  taskText: string;
  publication?: ManagedReviewPublication;
};

type ManagedRun =
  | { kind: "automation"; executionMode: string; triggerType: string }
  | {
      kind: "pr_review";
      repoOwner: string;
      repoName: string;
      prNumber: number;
      headSha: string;
      triggerType: string;
      publication?: ManagedReviewPublication;
    };

export function buildManagedChatPresentation(
  run: ManagedRun,
  messages: readonly WebAgentUIMessage[],
): ManagedChatPresentation | undefined {
  const original = messages[0];
  if (
    original?.role !== "user" ||
    original.parts.length !== 1 ||
    original.parts[0]?.type !== "text"
  )
    return undefined;
  const sourceText = original.parts[0].text;
  let task: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(sourceText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    task = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  let kind: ManagedChatPresentation["kind"];
  let taskText: string;
  if (run.kind === "automation") {
    if (
      task.taskType !== "automation" ||
      task.executionMode !== run.executionMode ||
      task.trigger !== run.triggerType ||
      typeof task.savedTaskInstructions !== "string" ||
      !task.savedTaskInstructions.trim()
    )
      return undefined;
    kind = "automation";
    taskText = task.savedTaskInstructions;
  } else {
    const repo = task.repository;
    const isMention = task.taskType === "github_mention";
    if (
      (!isMention && task.taskType !== "pr_review") ||
      (isMention && run.triggerType !== "pr_mention") ||
      !repo ||
      typeof repo !== "object" ||
      !("owner" in repo) ||
      !("name" in repo) ||
      repo.owner !== run.repoOwner ||
      repo.name !== run.repoName ||
      task.itemNumber !== run.prNumber
    )
      return undefined;
    const issue = task.itemType === "issue";
    if (
      issue
        ? !isMention || run.headSha !== "issue" || task.verifiedHeadSha !== null
        : task.itemType !== "pull_request" ||
          task.verifiedHeadSha !== run.headSha
    )
      return undefined;
    kind = isMention ? "github_mention" : "pr_review";
    const target = `${run.repoOwner}/${run.repoName} #${run.prNumber}`;
    const focus =
      typeof task.requestedFocus === "string" ? task.requestedFocus.trim() : "";
    taskText = isMention
      ? `${focus || "Inspect this item and provide helpful analysis."}\n\n${issue ? "Issue" : "Pull request"}: ${target}`
      : `Review pull request ${target}${typeof task.itemTitle === "string" && task.itemTitle.trim() ? `: ${task.itemTitle}` : ""}.\n\nCommit: ${run.headSha.slice(0, 7)}${focus ? `\n\nFocus: ${focus}` : ""}`;
  }
  return {
    kind,
    taskMessageId: original.id,
    sourceText,
    taskText,
    ...(run.kind === "pr_review" && run.publication
      ? { publication: run.publication }
      : {}),
  };
}

/** Replace only the validated terminal fenced block in the initial review
 * assistant message; progress, tools, raw stored history and publish result
 * stay untouched. A verdict is a review result, not proof it was posted. */
function reviewMarkdown(
  text: string,
  presentation: ManagedChatPresentation,
): string | undefined {
  const { kind, publication } = presentation;
  const confirmed =
    publication?.status === "completed" && Boolean(publication.githubReviewId);
  const pending = isReviewPublicationPending(publication);
  if (kind === "github_mention") {
    const draft = extractMentionReply(text);
    if (!draft) return undefined;
    const label = confirmed
      ? "Reply posted to GitHub"
      : pending
        ? "Awaiting GitHub publication"
        : "Not published to GitHub";
    const body =
      publication?.summary && !containsPrivateOutput(publication.summary)
        ? publication.summary
        : draft;
    return `**${label}**\n\n${body}`;
  }
  if (kind !== "pr_review") return undefined;
  // Validate syntax and safety only. The server-owned run supplies the
  // eventual verdict; a model's own approval declaration is never enough.
  const draft = extractPrReviewPayload(text, true);
  if (!draft.isStructuredReview) return undefined;
  const label =
    confirmed && publication?.verdict === "approve"
      ? "Approved on GitHub"
      : confirmed && publication?.verdict === "request_changes"
        ? "Changes requested on GitHub"
        : confirmed && publication?.verdict === "comment"
          ? "Comment posted to GitHub"
          : pending
            ? "Awaiting GitHub publication"
            : "Not published to GitHub";
  // Published and retained review records use the finalizer's sanitized
  // result (including a base-change downgrade) rather than model claims.
  const stored =
    publication?.summary && !containsPrivateOutput(publication.summary)
      ? publication
      : undefined;
  const parsed = stored ?? draft;
  const lines = [`**${label}**`, "", parsed.summary ?? ""];
  for (const finding of parsed.findings) {
    lines.push(
      "",
      `**[${finding.severity.toUpperCase()}] ${finding.title}**`,
      "",
    );
    if (finding.file)
      lines.push(
        `${finding.file}${finding.line ? `:${finding.line}` : ""}`,
        "",
      );
    lines.push(finding.description);
    if (finding.suggestion)
      lines.push("", `Suggested fix: ${finding.suggestion}`);
  }
  return lines.join("\n");
}

export function projectManagedChatMessages(
  messages: WebAgentUIMessage[],
  presentation: ManagedChatPresentation | undefined,
  isStreaming: boolean,
): WebAgentUIMessage[] {
  if (!presentation) return messages;
  const task = messages[0];
  if (
    task?.id !== presentation.taskMessageId ||
    task.role !== "user" ||
    task.parts.length !== 1 ||
    task.parts[0]?.type !== "text" ||
    task.parts[0].text !== presentation.sourceText
  )
    return messages;
  const display = [...messages];
  display[0] = {
    ...task,
    parts: [{ ...task.parts[0], text: presentation.taskText }],
  };
  if (presentation.kind === "automation") return display;
  // Only the first reply before any follow-up user message belongs to the
  // original managed task. A later ordinary question containing JSON is not
  // eligible. On a live initial reply, preserve the original stream.
  const reply = messages[1];
  if (!reply || reply.role !== "assistant") return display;
  const unsettled =
    (isStreaming && messages.length === 2) ||
    Boolean(
      reply.metadata?.turnError ||
      reply.metadata?.windowExhausted ||
      reply.metadata?.creditExhausted ||
      reply.metadata?.turnSpendCapped ||
      reply.metadata?.turnTimedOut,
    );

  if (presentation.kind === "pr_review") {
    // The entire submission step is an internal protocol. The model often
    // narrates before emitting the tool call; once that call is known, hide
    // the whole terminal segment, not just its raw input/output. Earlier
    // discovery/progress remains normal chat.
    const isSubmitPart = (part: (typeof reply.parts)[number]) =>
      part.type === "tool-submit_pr_review" ||
      (part.type === "dynamic-tool" && part.toolName === "submit_pr_review");
    const submitIndex = reply.parts.findIndex(isSubmitPart);
    if (submitIndex >= 0) {
      const terminalStart = reply.parts.findLastIndex(
        (part, index) => index < submitIndex && part.type === "step-start",
      );
      // A missing marker means there is no safe distinction between earlier
      // and terminal prose; fail closed rather than display raw arguments.
      const earlierParts =
        terminalStart >= 0 ? reply.parts.slice(0, terminalStart) : [];
      const publication = presentation.publication;
      const confirmed =
        publication?.status === "completed" &&
        Boolean(publication.githubReviewId);

      // Client assistant metadata and provider tool parts are not authority.
      // Show no typed draft at all before the server-owned publication row;
      // revalidate its stored fields before displaying them.
      const storedBlock =
        confirmed && publication?.summary && publication.verdict
          ? "\x60\x60\x60json\n" +
            JSON.stringify({
              verdict: publication.verdict,
              coverage:
                publication.verdict === "approve" ? "complete" : "unverified",
              summary: publication.summary,
              findings: publication.findings,
            }) +
            "\n\x60\x60\x60"
          : undefined;
      const markdown = storedBlock
        ? reviewMarkdown(storedBlock, presentation)
        : undefined;
      const fallback = confirmed
        ? "Review posted to GitHub. Details unavailable."
        : (!unsettled || (isStreaming && messages.length === 2)) &&
            isReviewPublicationPending(publication)
          ? "Submitting review for validation…"
          : "Review submission was not published.";
      display[1] = {
        ...reply,
        parts: [
          ...earlierParts,
          { type: "step-start" },
          { type: "text", text: markdown ?? fallback },
        ],
      };
      return display;
    }
  }
  if (unsettled) return display;
  const terminal = extractReviewFinalText(reply.parts);
  if (!terminal) return display;
  // Current contract emits a single JSON block in the terminal text part.
  // If the model split the block across parts, retain original presentation
  // instead of incorrectly removing surrounding prose or tool evidence.
  const idx = reply.parts.findLastIndex((p) => p.type === "text");
  const part = reply.parts[idx];
  if (part?.type !== "text" || part.state === "streaming") return display;
  if (
    reply.metadata?.lastStepFinishReason &&
    reply.metadata.lastStepFinishReason !== "stop"
  )
    return display;
  const start = [...part.text.matchAll(/^```json\r?$/gim)].at(-1)?.index;
  if (start === undefined) return display;
  const fenced = part.text.slice(start);
  if (!terminal.trimEnd().endsWith(fenced.trimEnd())) return display;
  const markdown = reviewMarkdown(fenced.trim(), presentation);
  if (!markdown) return display;
  const prefix = part.text.slice(0, start).trimEnd();
  display[1] = {
    ...reply,
    parts: reply.parts.map((p, j) =>
      j === idx
        ? { ...part, text: prefix ? `${prefix}\n\n${markdown}` : markdown }
        : p,
    ),
  };
  return display;
}
