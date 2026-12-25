import {
  requireAuthenticatedUser,
  requireOwnedSessionChat,
} from "@/app/api/sessions/_lib/session-context";
import { getChatMessageById } from "@/lib/db/sessions";
import {
  getRecordedCommit,
  storedMessageParts,
  githubCommitFileToDiff,
} from "@/lib/chat/version-review";
import { extractChangedFilesFromParts } from "@/lib/chat/turn-versions";
import { getUserOctokit } from "@/lib/github/client";

/** Read the immutable commit attached to this exact assistant message. No VM
 * access, no AI call, no arbitrary client-provided commit or repository. */
export async function GET(
  req: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return auth.response;
  const { sessionId } = await context.params;
  const messageId = new URL(req.url).searchParams.get("messageId");
  if (!messageId)
    return Response.json({ error: "Missing messageId" }, { status: 400 });
  const message = await getChatMessageById(messageId);
  if (!message || message.role !== "assistant")
    return Response.json({ error: "Version not found" }, { status: 404 });
  const owned = await requireOwnedSessionChat({
    userId: auth.userId,
    sessionId,
    chatId: message.chatId,
  });
  if (!owned.ok) return owned.response;
  const parts = storedMessageParts(message.parts);
  const commit = getRecordedCommit(parts);
  const { repoOwner, repoName, sandboxState } = owned.sessionRecord;
  if (!commit || !repoOwner || !repoName || !commit.url)
    return Response.json({ files: [] });
  // A user may have reconnected this session to a different repository.
  // Never resolve old turn history against the current wrong repo.
  const expectedUrl = `https://github.com/${encodeURIComponent(repoOwner)}/${encodeURIComponent(repoName)}/commit/${commit.sha}`;
  if (commit.url.toLowerCase() !== expectedUrl.toLowerCase())
    return Response.json({ files: [] });
  const cwd =
    sandboxState?.type === "boxd" ? "/home/boxd/workspace" : "/vercel/sandbox";
  const wanted = extractChangedFilesFromParts(parts, cwd);
  if (!wanted.size) return Response.json({ files: [] });
  try {
    const octokit = await getUserOctokit(auth.userId);
    if (!octokit) return Response.json({ files: [] });
    const matches = [];
    // GitHub paginates large commit file lists; bound expensive reads, and let
    // missing/omitted files retain their recorded evidence in the UI.
    for (let page = 1; page <= 3; page++) {
      const { data } = await octokit.rest.repos.getCommit({
        owner: repoOwner,
        repo: repoName,
        ref: commit.sha,
        per_page: 100,
        page,
      });
      if (data.sha.toLowerCase() !== commit.sha.toLowerCase())
        return Response.json({ files: [] });
      const files = data.files ?? [];
      for (const file of files)
        if (
          wanted.has(file.filename) ||
          (file.previous_filename && wanted.has(file.previous_filename))
        )
          matches.push(githubCommitFileToDiff(file));
      if (files.length < 100 || matches.length >= wanted.size) break;
    }
    return Response.json(
      { files: matches },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch {
    return Response.json({ files: [] });
  }
}
