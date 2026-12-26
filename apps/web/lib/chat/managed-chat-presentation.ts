import type { WebAgentUIMessage } from "@/app/types";
import {
  extractMentionReply,
  extractPrReviewPayload,
  extractReviewFinalText,
} from "@/lib/review/publishable-output";

/** Only built on the server from an ownership-checked run row and its original
 * task message. The raw message remains in the actual history. */
export type ManagedChatPresentation = {
  kind: "automation" | "pr_review" | "github_mention";
  taskMessageId: string;
  sourceText: string;
  taskText: string;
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
  return { kind, taskMessageId: original.id, sourceText, taskText };
}

/** Replace only the validated terminal fenced block in the initial review
 * assistant message; progress, tools, raw stored history and publish result
 * stay untouched. A verdict is a review result, not proof it was posted. */
function reviewMarkdown(
  text: string,
  kind: ManagedChatPresentation["kind"],
): string | undefined {
  if (kind === "github_mention") return extractMentionReply(text) ?? undefined;
  if (kind !== "pr_review") return undefined;
  const parsed = extractPrReviewPayload(text);
  if (!parsed.isStructuredReview) return undefined;
  const label =
    parsed.verdict === "approve"
      ? "Approve"
      : parsed.verdict === "request_changes"
        ? "Changes requested"
        : "Comment";
  const lines = [
    `**Review result: ${label}**${parsed.confidence !== null ? ` · Confidence ${parsed.confidence}/5` : ""}`,
    "",
    parsed.summary,
  ];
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
  if (
    !reply ||
    reply.role !== "assistant" ||
    (isStreaming && messages.length === 2) ||
    reply.metadata?.turnError ||
    reply.metadata?.windowExhausted ||
    reply.metadata?.creditExhausted ||
    reply.metadata?.turnSpendCapped ||
    reply.metadata?.turnTimedOut
  )
    return display;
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
  const markdown = reviewMarkdown(fenced.trim(), presentation.kind);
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
