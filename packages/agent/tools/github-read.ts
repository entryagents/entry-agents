import { tool } from "ai";
import { z } from "zod";
import type { AgentContext } from "../types";
import { isCompleteGithubFilePatch } from "./github-pr-patch";

export const githubReadInputSchema = z.object({
  action: z.enum([
    "get_pr",
    "list_pr_files",
    "get_pr_diff",
    "get_file",
    "list_issues",
    "list_commits",
    "list_releases",
    "list_pr_comments",
  ]),
  owner: z
    .string()
    .max(100)
    .optional()
    .describe(
      "GitHub owner/org. Defaults to the connected repository owner if omitted.",
    ),
  repo: z
    .string()
    .max(100)
    .optional()
    .describe(
      "GitHub repository name. Defaults to the connected repository name if omitted.",
    ),
  prNumber: z.number().int().positive().optional(),
  path: z.string().optional(),
  ref: z.string().optional(),
  state: z.enum(["open", "closed", "all"]).optional(),
  page: z
    .number()
    .int()
    .min(1)
    .max(3000)
    .optional()
    .describe(
      "PR file list page (start at 1; keep limit identical between pages).",
    ),
  fileView: z
    .enum(["manifest", "patches"])
    .optional()
    .describe(
      "PR files only: manifest returns lightweight paths, status and change counts; patches returns bounded per-file diffs (use a small limit for full patch reads).",
    ),
  limit: z
    .number()
    .optional()
    .describe(
      "Max list items per page (automatically clamped to 1..40; ignored for get_file).",
    ),
});

export type GithubReadInput = z.infer<typeof githubReadInputSchema>;

const REVIEW_READ_AUTH_TIMEOUT_MS = 30_000;

/**
 * Auth can include DB/OAuth resolution before GitHub sees a request. Bound
 * the tool's wait even if a dependency cannot honour AbortSignal. A timed
 * out resolver is not proof of a denied grant; never fall back to OAuth or
 * an anonymous read. Observe late rejection and discard any late result.
 */
async function resolveScopedReviewReadToken(
  resolve: ((signal?: AbortSignal) => Promise<string | null>) | undefined,
  signal: AbortSignal,
): Promise<string | null> {
  if (!resolve || signal.aborted) return null;
  let onAbort: () => void = () => {};
  try {
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const token = Promise.resolve().then(() => {
      if (signal.aborted) return null;
      return resolve(signal);
    });
    return await Promise.race([token.catch(() => null), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export const githubReadTool = tool({
  description:
    "Sandbox-free read-only GitHub REST API inspector for PR metadata, changed files, diffs, repository files, issues, commits, comments, and releases. Strictly bounded output.",
  inputSchema: githubReadInputSchema,
  execute: async (input, { experimental_context, abortSignal }) => {
    const ctx = experimental_context as AgentContext | undefined;
    const resolvedOwner = input.owner?.trim() || ctx?.github?.repoOwner?.trim();
    const resolvedRepo = input.repo?.trim() || ctx?.github?.repoName?.trim();
    if (!resolvedOwner || !resolvedRepo) {
      return {
        ok: false,
        error:
          "Both owner and repo are required when no connected GitHub repository context is present.",
      };
    }
    if (
      ctx?.github?.readOnly &&
      (resolvedOwner.toLowerCase() !== ctx.github.repoOwner?.toLowerCase() ||
        resolvedRepo.toLowerCase() !== ctx.github.repoName?.toLowerCase())
    ) {
      return {
        ok: false,
        error: "Review reads are scoped to the linked repository.",
      };
    }
    const reviewAuthSignal = ctx?.github?.readOnly
      ? AbortSignal.any([
          AbortSignal.timeout(REVIEW_READ_AUTH_TIMEOUT_MS),
          ...(abortSignal ? [abortSignal] : []),
        ])
      : undefined;
    const token = reviewAuthSignal
      ? await resolveScopedReviewReadToken(
          ctx?.github?.getReadToken?.bind(ctx.github),
          reviewAuthSignal,
        )
      : ((await ctx?.github?.getReadToken?.().catch(() => null)) ??
        (await ctx?.github?.getGitToken?.().catch(() => null)) ??
        null);
    if (reviewAuthSignal?.aborted || abortSignal?.aborted) {
      return {
        ok: false,
        error: "GitHub read authorization was interrupted or timed out.",
      };
    }
    if (ctx?.github?.readOnly && !token) {
      return {
        ok: false,
        error: "No authorized repository-scoped review read token.",
      };
    }
    const clampedLimit = Math.min(
      40,
      Math.max(
        1,
        Math.trunc(
          typeof input.limit === "number" && Number.isFinite(input.limit)
            ? input.limit
            : 20,
        ),
      ),
    );
    const owner = encodeURIComponent(resolvedOwner);
    const repo = encodeURIComponent(resolvedRepo);
    const headers: Record<string, string> = {
      Accept:
        input.action === "get_pr_diff"
          ? "application/vnd.github.v3.diff"
          : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "EntryAgent/1.0",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let endpoint = "";
    switch (input.action) {
      case "get_pr":
        if (!input.prNumber)
          return { ok: false, error: "prNumber is required" };
        endpoint = `/repos/${owner}/${repo}/pulls/${input.prNumber}`;
        break;
      case "list_pr_files":
        if (!input.prNumber)
          return { ok: false, error: "prNumber is required" };
        endpoint = `/repos/${owner}/${repo}/pulls/${input.prNumber}/files?per_page=${clampedLimit}${input.page ? `&page=${input.page}` : ""}`;
        break;
      case "get_pr_diff":
        if (!input.prNumber)
          return { ok: false, error: "prNumber is required" };
        endpoint = `/repos/${owner}/${repo}/pulls/${input.prNumber}`;
        break;
      case "get_file": {
        if (!input.path) return { ok: false, error: "path is required" };
        const cleanPath = input.path
          .split("/")
          .map((s) => encodeURIComponent(s))
          .join("/");
        const refQuery = input.ref
          ? `?ref=${encodeURIComponent(input.ref)}`
          : "";
        endpoint = `/repos/${owner}/${repo}/contents/${cleanPath}${refQuery}`;
        break;
      }
      case "list_issues":
        endpoint = `/repos/${owner}/${repo}/issues?state=${input.state ?? "open"}&per_page=${clampedLimit}`;
        break;
      case "list_commits": {
        const shaQ = input.ref ? `&sha=${encodeURIComponent(input.ref)}` : "";
        endpoint = `/repos/${owner}/${repo}/commits?per_page=${clampedLimit}${shaQ}`;
        break;
      }
      case "list_releases":
        endpoint = `/repos/${owner}/${repo}/releases?per_page=${clampedLimit}`;
        break;
      case "list_pr_comments":
        if (!input.prNumber)
          return { ok: false, error: "prNumber is required" };
        endpoint = `/repos/${owner}/${repo}/issues/${input.prNumber}/comments?per_page=${clampedLimit}`;
        break;
    }

    try {
      const res = await fetch(`https://api.github.com${endpoint}`, {
        headers,
        signal: AbortSignal.any([
          AbortSignal.timeout(15_000),
          ...(abortSignal ? [abortSignal] : []),
        ]),
      });
      if (!res.ok) {
        const errText = (await res.text()).slice(0, 400);
        return { ok: false, status: res.status, error: errText };
      }

      if (input.action === "get_pr_diff") {
        const diff = await res.text();
        return {
          ok: true,
          truncated: diff.length > 14_000,
          totalChars: diff.length,
          diff: diff.slice(0, 14_000),
        };
      }

      const json = (await res.json()) as unknown;

      if (input.action === "get_file" && json && typeof json === "object") {
        const fileObj = json as {
          type?: string;
          path?: string;
          size?: number;
          encoding?: string;
          content?: string;
        };
        if (
          fileObj.type !== "file" ||
          typeof fileObj.path !== "string" ||
          fileObj.encoding !== "base64" ||
          typeof fileObj.content !== "string" ||
          typeof fileObj.size !== "number" ||
          !Number.isSafeInteger(fileObj.size) ||
          fileObj.size < 0
        ) {
          return {
            ok: false,
            error: "GitHub did not return a supported whole-file body.",
          };
        }
        const encoded = fileObj.content.replaceAll(/\s/g, "");
        const bytes = Buffer.from(encoded, "base64");
        const decoded = bytes.toString("utf8");
        if (
          bytes.toString("base64") !== encoded ||
          bytes.length !== fileObj.size ||
          !Buffer.from(decoded, "utf8").equals(bytes)
        ) {
          return {
            ok: false,
            error:
              "GitHub file body was incomplete or is not valid UTF-8 text.",
          };
        }
        return {
          ok: true,
          path: fileObj.path,
          size: fileObj.size,
          encoding: "utf8" as const,
          truncated: decoded.length > 12_000,
          content: decoded.slice(0, 12_000),
        };
      }

      if (input.action === "list_pr_files" && Array.isArray(json)) {
        const hasNextPage = /rel="next"/.test(res.headers.get("Link") ?? "");
        const maxPatchChars = input.fileView === "patches" ? 10_000 : 1600;
        const files = json.map((f: Record<string, unknown>) => {
          const metadata = {
            filename: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            ...(typeof f.previous_filename === "string"
              ? { previousFilename: f.previous_filename }
              : {}),
          };
          if (input.fileView === "manifest") return metadata;
          const patch =
            typeof f.patch === "string"
              ? f.patch.slice(0, maxPatchChars)
              : undefined;
          const patchComplete =
            typeof f.patch === "string" &&
            f.patch.length <= maxPatchChars &&
            isCompleteGithubFilePatch(patch, f.additions, f.deletions);
          return {
            ...metadata,
            patch,
            patchTruncated:
              typeof f.patch === "string" && f.patch.length > maxPatchChars,
            patchComplete,
          };
        });
        return {
          ok: true,
          truncated: hasNextPage,
          page: input.page ?? 1,
          perPage: clampedLimit,
          hasNextPage,
          fileView: input.fileView ?? "patches",
          files,
        };
      }

      if (input.action === "get_pr" && json && typeof json === "object") {
        const pr = json as Record<string, unknown>;
        return {
          ok: true,
          number: pr.number,
          title: pr.title,
          state: pr.state,
          draft: pr.draft,
          htmlUrl: pr.html_url,
          body: typeof pr.body === "string" ? pr.body.slice(0, 3000) : "",
          additions: pr.additions,
          deletions: pr.deletions,
          changedFiles: pr.changed_files,
          head: (pr.head as Record<string, unknown> | undefined)?.ref,
          headSha: (pr.head as Record<string, unknown> | undefined)?.sha,
          base: (pr.base as Record<string, unknown> | undefined)?.ref,
          baseSha: (pr.base as Record<string, unknown> | undefined)?.sha,
        };
      }

      return { ok: true, data: json };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  toModelOutput: ({ output }) => {
    const json = JSON.stringify(output);
    return {
      type: "text" as const,
      value:
        json.length <= 14_000
          ? json
          : JSON.stringify({
              ok: false,
              truncated: true,
              error:
                "Tool result exceeded the model-output budget. For PR files use fileView=manifest, smaller limit and page; for patches use fileView=patches and limit=1. Do not claim coverage from this result.",
            }),
    };
  },
});
