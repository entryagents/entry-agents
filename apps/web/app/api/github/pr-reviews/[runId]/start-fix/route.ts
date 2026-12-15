import { z } from "zod";
import { requireAuthenticatedUser } from "@/app/api/chat/_lib/chat-context";
import {
  getPrReviewRunById,
  markPrReviewFixTriggered,
} from "@/lib/db/automations";
import { updateSession } from "@/lib/db/sessions";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ runId: string }> };

const bodySchema = z
  .object({
    findingIndex: z.number().int().min(0).optional(),
    force: z.boolean().optional(),
  })
  .optional();

export async function POST(req: Request, context: RouteContext) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;

  const { runId } = await context.params;
  const run = await getPrReviewRunById(runId);
  if (!run || run.userId !== auth.userId) {
    return Response.json({ error: "PR review run not found" }, { status: 404 });
  }

  const rawBody = await req.json().catch(() => ({}));
  const parsed = bodySchema.safeParse(rawBody);
  const findingIndex = parsed.success ? parsed.data?.findingIndex : undefined;
  const force = parsed.success ? Boolean(parsed.data?.force) : false;

  if (run.sessionId) {
    await updateSession(run.sessionId, {
      readOnlyGithub: false,
      permissionModeOverride: "autoAccept",
    }).catch(() => {});
  }

  const { alreadyTriggered } = await markPrReviewFixTriggered(run.id);
  if (alreadyTriggered && !force && findingIndex === undefined) {
    return Response.json({
      alreadyTriggered: true,
      chatId: run.chatId,
      sessionId: run.sessionId,
      prompt: null,
    });
  }

  const findings = run.findings ?? [];
  const selectedFindings =
    findingIndex !== undefined && findings[findingIndex]
      ? [findings[findingIndex]!]
      : findings;

  const promptLines = [
    `Fix the code review findings from PR #${run.prNumber} (${run.repoOwner}/${run.repoName}) on branch \`${run.headBranch ?? "the PR branch"}\`.`,
    "",
  ];

  if (selectedFindings.length > 0) {
    promptLines.push("Findings to fix:");
    selectedFindings.forEach((f, idx) => {
      const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
      promptLines.push(
        `${idx + 1}. [${f.severity.toUpperCase()}] ${f.title}${loc}: ${f.description}`,
      );
      if (f.suggestion) {
        promptLines.push(`   Suggested fix: ${f.suggestion}`);
      }
    });
  } else {
    promptLines.push(
      "Address the issues identified in the review above, verify with typecheck/tests, and prepare a clean commit on the PR branch.",
    );
  }

  promptLines.push(
    "",
    "Verify your changes cleanly and summarize what was fixed before pushing.",
  );

  return Response.json({
    alreadyTriggered: false,
    chatId: run.chatId,
    sessionId: run.sessionId,
    prompt: promptLines.join("\n"),
  });
}
