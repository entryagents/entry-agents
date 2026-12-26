import type { PrReviewFinding } from "@/lib/db/schema";

/** Only the terminal tool-free step can supply public-facing output. Earlier
 * text is progress narration; reasoning, tool calls and outputs are private. */
export function extractReviewFinalText(parts: readonly unknown[]): string {
  const terminalParts: unknown[] = [];
  for (const part of parts) {
    if (
      part &&
      typeof part === "object" &&
      "type" in part &&
      part.type === "step-start"
    ) {
      terminalParts.length = 0;
    } else {
      terminalParts.push(part);
    }
  }
  const text: string[] = [];
  for (const part of terminalParts) {
    if (!part || typeof part !== "object" || !("type" in part)) continue;
    const type = part.type;
    if (
      typeof type === "string" &&
      (type.startsWith("tool-") ||
        type === "dynamic-tool" ||
        type === "tool-invocation")
    ) {
      return "";
    }
    if (type === "text" && "text" in part && typeof part.text === "string") {
      if ("state" in part && part.state === "streaming") return "";
      text.push(part.text);
    }
  }
  return text.join("\n\n");
}

const privateContent =
  /<!--|<\/?(?:think|thinking|analysis|reasoning|scratchpad)(?:\s[^>]*)?>|(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[a-z0-9_-]{16,}|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\bBearer\s+[a-z0-9._~-]{24,}/i;

export function containsPrivateOutput(text: string): boolean {
  return privateContent.test(text);
}

function safePublicField(text: unknown, max: number): text is string {
  return (
    typeof text === "string" &&
    text.trim().length > 0 &&
    text.length <= max &&
    !containsPrivateOutput(text)
  );
}

/** Single terminal JSON object; never fall back to arbitrary text. */
function terminalJson(text: string): Record<string, unknown> | null {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.pop()?.trim() !== "```") return null;
  let start = lines.length - 1;
  while (start >= 0 && !lines[start]?.startsWith("```")) start--;
  if (start < 0 || lines[start]?.trim().toLowerCase() !== "```json")
    return null;
  const json = lines.slice(start + 1).join("\n");
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function extractPrReviewPayload(assistantText: string): {
  verdict: "approve" | "comment" | "request_changes";
  summary: string;
  findings: PrReviewFinding[];
  confidence: number | null;
  isStructuredReview: boolean;
} {
  const invalid = {
    verdict: "comment" as const,
    summary: "",
    findings: [],
    confidence: null,
    isStructuredReview: false,
  };
  const parsed = terminalJson(assistantText);
  if (!parsed) return invalid;
  const verdict = parsed.verdict;
  if (
    verdict !== "approve" &&
    verdict !== "comment" &&
    verdict !== "request_changes"
  )
    return invalid;
  if (
    !safePublicField(parsed.summary, 3500) ||
    !Array.isArray(parsed.findings) ||
    parsed.findings.length > 30
  )
    return invalid;

  const coverage = parsed.coverage;
  if (
    coverage !== undefined &&
    coverage !== "complete" &&
    coverage !== "partial" &&
    coverage !== "unverified"
  )
    return invalid;

  const findings: PrReviewFinding[] = [];
  for (const f of parsed.findings) {
    if (!f || typeof f !== "object" || Array.isArray(f)) return invalid;
    const item = f as Record<string, unknown>;
    const severity = item.severity;
    if (
      severity !== "critical" &&
      severity !== "high" &&
      severity !== "medium" &&
      severity !== "low" &&
      severity !== "nit"
    )
      return invalid;
    if (
      !safePublicField(item.title, 180) ||
      !safePublicField(item.description, 1000)
    )
      return invalid;
    if (item.file !== undefined && !safePublicField(item.file, 260))
      return invalid;
    if (
      item.line !== undefined &&
      (typeof item.line !== "number" ||
        !Number.isInteger(item.line) ||
        item.line < 1 ||
        !item.file)
    )
      return invalid;
    if (item.suggestion !== undefined && !safePublicField(item.suggestion, 800))
      return invalid;
    findings.push({
      severity,
      title: item.title.replace(/\s+/g, " ").trim(),
      description: item.description.trim(),
      ...(typeof item.file === "string" ? { file: item.file } : {}),
      ...(typeof item.line === "number" ? { line: item.line } : {}),
      ...(typeof item.suggestion === "string"
        ? { suggestion: item.suggestion }
        : {}),
    });
  }
  // Never publish an internally contradictory approval.
  if (
    (verdict === "approve" &&
      findings.some(
        (f) => f.severity === "critical" || f.severity === "high",
      )) ||
    (verdict === "request_changes" && findings.length === 0)
  )
    return invalid;
  const confidence =
    typeof parsed.confidence === "number" &&
    Number.isFinite(parsed.confidence) &&
    parsed.confidence >= 0 &&
    parsed.confidence <= 5
      ? Math.round(parsed.confidence)
      : null;
  // Legacy payloads without coverage remain useful comments, not approvals.
  // The declaration is necessary but not independently sufficient evidence.
  if (verdict === "approve" && coverage !== "complete") {
    return {
      verdict: "comment",
      summary:
        "Approval withheld: complete review coverage was not established. " +
        parsed.summary.trim().slice(0, 3400),
      findings,
      confidence: confidence === null ? null : Math.min(confidence, 2),
      isStructuredReview: true,
    };
  }
  return {
    verdict,
    summary: parsed.summary.trim(),
    findings,
    confidence,
    isStructuredReview: true,
  };
}

/** Custom mentions have a distinct explicit publication contract. No raw
 * assistant transcript or earlier JSON snippets may become a GitHub comment. */
export function extractMentionReply(assistantText: string): string | null {
  const parsed = terminalJson(assistantText);
  if (
    !parsed ||
    Object.keys(parsed).length !== 1 ||
    !safePublicField(parsed.reply, 12000)
  )
    return null;
  return parsed.reply.trim();
}
