import { tool } from "ai";
import { z } from "zod";
import { serializeBoundedForModel } from "./output-bounds";
import { isAgentContext } from "./utils";
import type { GithubCliToolResult } from "../types";

const githubCliInputSchema = z.object({
  action: z
    .enum(["commit_and_push", "api", "cli"])
    .describe(
      "'commit_and_push': commit and push all current uncommitted sandbox changes to the connected repo on the current branch. 'api': call any GitHub REST API endpoint for this repo (or beyond) -- list/create/update/close/merge pull requests and issues, read or post comments and reviews, manage labels, branches, releases, etc. 'cli': run an arbitrary gh <args> command for anything a single REST call can't cover cleanly (gh pr create/checks/review, gh run watch/rerun, gh release create with assets, gh workflow run with inputs, gh issue develop, etc.).",
    ),
  commitTitle: z
    .string()
    .max(72)
    .optional()
    .describe(
      "Only used with action 'commit_and_push'. Short, conventional-commit style title (e.g. 'fix: handle nested repos'). If omitted, one is auto-generated from the staged diff.",
    ),
  commitBody: z
    .string()
    .optional()
    .describe(
      "Only used with action 'commit_and_push'. Optional longer commit body/description.",
    ),
  method: z
    .enum(["GET", "POST", "PATCH", "PUT", "DELETE"])
    .optional()
    .describe(
      "Only used with action 'api'. HTTP method for the GitHub REST call. Defaults to GET.",
    ),
  path: z
    .string()
    .optional()
    .describe(
      "Only used with action 'api'. GitHub REST API path. Relative to this session's connected repo by default -- e.g. 'pulls/12/comments', 'issues/3/labels', 'pulls/12/merge'. Prefix with '/' for any other endpoint, e.g. '/user' or '/orgs/{org}/repos'.",
    ),
  params: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Only used with action 'api'. Octokit-style params: keys matching {templates} in the path fill the URL, everything else becomes query params (GET/DELETE) or JSON body fields (POST/PATCH/PUT). E.g. for 'issues/{issue_number}/comments' pass { issue_number: 12, body: 'Looks good!' }.",
    ),
  args: z
    .string()
    .optional()
    .describe(
      "Only used with action 'cli'. Everything that goes after gh on the command line, e.g. 'pr create --title \"fix\" --body \"...\" --base main', 'pr checks 12', 'run list --limit 5', 'release create v1.0.0 ./dist/app.zip'. Do not include the word 'gh' itself, and never pass a token yourself -- authentication and repo scoping are injected automatically for this session's connected repo.",
    ),
});

export type GithubCliToolInput = z.infer<typeof githubCliInputSchema>;

/**
 * Single entry point for every GitHub action the agent can take on its
 * own initiative, mirroring the vercelCliTool pattern: one action-based
 * tool instead of a tool-per-action, with a generic REST passthrough
 * (action 'api') so the agent can do essentially anything the GitHub API
 * supports -- not just the couple of actions we thought to hardcode.
 * Both actions route through closures injected by the web app in
 * AgentContext.github (see apps/web/app/workflows/chat.ts) rather than
 * touching git credentials or the GitHub API directly:
 *
 * - commit_and_push -> github.commitAndPush(): the SAME verified-commit
 *   path as the UI's "Commit & Push" button (stage-all -> build commit
 *   intent -> signed GitHub API commit). Kept as its own action because
 *   it depends on the sandbox's actual working-tree diff, which isn't
 *   expressible as a plain REST call.
 * - api -> github.request(): a generic Octokit request, same
 *   authenticated GitHub App client as commitAndPush -- see
 *   apps/web/lib/github/client.ts getOctokit().
 *
 * This tool can't exist without that injected context (packages/agent
 * has no DB or GitHub App access of its own), so each action degrades to
 * a clear error instead of failing silently when nothing is injected, or
 * when no repo is connected yet.
 */
const GITHUB_BOILERPLATE_KEYS = new Set([
  "node_id",
  "gravatar_id",
  "followers_url",
  "following_url",
  "gists_url",
  "starred_url",
  "subscriptions_url",
  "organizations_url",
  "repos_url",
  "events_url",
  "received_events_url",
  "hooks_url",
  "issue_events_url",
  "assignees_url",
  "branches_url",
  "tags_url",
  "blobs_url",
  "git_tags_url",
  "git_refs_url",
  "trees_url",
  "statuses_url",
  "languages_url",
  "stargazers_url",
  "contributors_url",
  "subscribers_url",
  "subscription_url",
  "commits_url",
  "git_commits_url",
  "comments_url",
  "issue_comment_url",
  "contents_url",
  "compare_url",
  "merges_url",
  "archive_url",
  "downloads_url",
  "issues_url",
  "pulls_url",
  "milestones_url",
  "notifications_url",
  "labels_url",
  "releases_url",
  "deployments_url",
  "keys_url",
  "collaborators_url",
  "teams_url",
  "forks_url",
  "mirror_url",
]);

const MAX_GITHUB_API_DATA_CHARS = 12_000;

export function stripGitHubBoilerplate(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripGitHubBoilerplate(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (GITHUB_BOILERPLATE_KEYS.has(key)) continue;
    out[key] = stripGitHubBoilerplate(val, depth + 1);
  }
  return out;
}

export function boundGitHubApiData(data: unknown): unknown {
  const cleaned = stripGitHubBoilerplate(data);
  const serialized = JSON.stringify(cleaned);
  if (!serialized || serialized.length <= MAX_GITHUB_API_DATA_CHARS) {
    return cleaned;
  }
  const head = Math.floor(MAX_GITHUB_API_DATA_CHARS * 0.75);
  const tail = MAX_GITHUB_API_DATA_CHARS - head;
  return {
    truncated: true,
    originalChars: serialized.length,
    preview: `${serialized.slice(0, head)}\n\n[... ${serialized.length - MAX_GITHUB_API_DATA_CHARS} chars omitted — narrow per_page/query to inspect specific items ...]\n\n${serialized.slice(-tail)}`,
  };
}

export function githubCliTool() {
  return tool({
    description:
      "Take GitHub actions for this user: commit_and_push (commit and push all current uncommitted sandbox changes, using the exact same verified path as the UI's 'Commit & Push' button), api (call any GitHub REST API endpoint -- PRs, issues, comments, reviews, labels, merges, branches, releases, anything), or cli (run an arbitrary authenticated `gh <args>` command for anything the api action can't express as one REST call).\n\nThe 'api' action works even when NO repository is connected to this chat -- it acts on the user's GitHub account. Paths are resolved as follows: a path starting with '/' is an absolute API path resolved as-is ('/user', '/repos/{owner}/{repo}/pulls'), while a repo-relative path is expanded against the connected repository. If no repo is connected, use absolute paths.\n\nUse 'api' for simple one-shot REST reads/writes (fetching PR comments, adding a label). Use 'cli' for multi-step or file-upload gh workflows (gh pr create with a body from a file, gh release create with asset uploads, gh run watch, gh workflow run with typed -f inputs). commit_and_push and cli require a connected repository and return a clear error otherwise -- relay that to the user (repo icon next to the chat), don't try to work around it with raw git commands.",
    inputSchema: githubCliInputSchema,
    execute: async (
      input,
      { experimental_context },
    ): Promise<GithubCliToolResult> => {
      if (
        !isAgentContext(experimental_context) ||
        !experimental_context.github
      ) {
        return {
          success: false,
          action: input.action,
          error: "GitHub tools aren't available in this environment.",
        };
      }

      const { github } = experimental_context;

      // Per-action gating: both `api` (with absolute paths like "/user") and
      // `cli` (e.g. "repo list", "pr view 12 -R owner/repo", "api /user") work
      // account-wide even when no repository is connected to this chat.
      // Only `commit_and_push` and repo-relative `api` paths require a linked repo.
      const requestPath = input.path ?? "";
      const needsRepo =
        input.action === "commit_and_push" ||
        (input.action === "api" && !requestPath.startsWith("/"));
      if (needsRepo && !github.hasRepo) {
        return {
          success: false,
          action: input.action,
          error:
            input.action === "api"
              ? "No repository is connected to this session, and this path is repo-relative. Use an absolute path (e.g. '/user', '/repos/{owner}/{repo}/pulls') to act on the user's GitHub account directly, or connect a repository via the repo icon next to the chat."
              : "No GitHub repository is connected to this session yet. Ask the user to connect one via the repo icon next to the chat, then try again.",
        };
      }

      if (input.action === "commit_and_push") {
        try {
          const result = await github.commitAndPush({
            commitTitle: input.commitTitle,
            commitBody: input.commitBody,
          });
          return {
            success: result.committed,
            action: input.action,
            committed: result.committed,
            pushed: result.pushed,
            commitSha: result.commitSha,
            commitUrl: result.commitUrl,
            error: result.error,
          };
        } catch (error) {
          return {
            success: false,
            action: input.action,
            committed: false,
            pushed: false,
            error: error instanceof Error ? error.message : "Commit failed",
          };
        }
      }

      if (input.action === "cli") {
        if (!input.args) {
          return {
            success: false,
            action: input.action,
            error: "Action 'cli' requires 'args'.",
          };
        }
        try {
          const result = await github.cli({ args: input.args });
          const capText = (text: string | undefined, max = 16_000) => {
            if (!text || text.length <= max) return text;
            const head = Math.floor(max * 0.7);
            const tail = max - head;
            return `${text.slice(0, head)}\n\n[... ${text.length - max} chars omitted ...]\n\n${text.slice(-tail)}`;
          };
          return {
            success: result.success,
            action: input.action,
            exitCode: result.exitCode,
            stdout: capText(result.stdout),
            stderr: capText(result.stderr, 8_000),
            error: result.error,
          };
        } catch (error) {
          return {
            success: false,
            action: input.action,
            error:
              error instanceof Error ? error.message : "gh CLI command failed",
          };
        }
      }

      if (!input.path) {
        return {
          success: false,
          action: input.action,
          error: "Action 'api' requires a 'path'.",
        };
      }

      try {
        const result = await github.request({
          method: input.method ?? "GET",
          path: input.path,
          params: input.params,
        });
        return {
          success: result.success,
          action: input.action,
          status: result.status,
          data: boundGitHubApiData(result.data),
          error: result.error,
        };
      } catch (error) {
        return {
          success: false,
          action: input.action,
          error:
            error instanceof Error
              ? error.message
              : "GitHub API request failed",
        };
      }
    },
    toModelOutput: ({ output }) =>
      serializeBoundedForModel(output, {
        maxChars: 12_000,
        label: "github_cli output",
      }),
  });
}
