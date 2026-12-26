import { tool } from "ai";
import { z } from "zod";
import { serializeBoundedForModel } from "./output-bounds";
import { isAgentContext } from "./utils";
import type { GithubCliToolResult } from "../types";

const githubCliInputSchema = z.object({
  action: z
    .enum(["commit_and_push", "create_pr", "api", "cli"])
    .describe(
      "'commit_and_push': commit and push all current uncommitted sandbox changes to the connected repo on the current branch. 'create_pr': commit/push any pending changes, automatically summarize the real git diff into a structured PR title + description (Summary + grouped Changes by file), open the PR on GitHub, and link it to this session. 'api': call any GitHub REST API endpoint for this repo (or beyond). 'cli': run an arbitrary gh <args> command.",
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
  title: z
    .string()
    .max(120)
    .optional()
    .describe(
      "Only used with action 'create_pr'. Optional PR title; leave omitted to auto-generate a concise conventional title from the diff.",
    ),
  body: z
    .string()
    .optional()
    .describe(
      "Only used with action 'create_pr'. Optional PR description; leave omitted to auto-generate a structured markdown summary from the real git diff.",
    ),
  baseBranch: z
    .string()
    .optional()
    .describe(
      "Only used with action 'create_pr'. Target base branch (defaults to the repo's default branch, e.g. 'main').",
    ),
  draft: z
    .boolean()
    .optional()
    .describe("Only used with action 'create_pr'. Create as a draft PR."),
  autoSummarize: z
    .boolean()
    .optional()
    .describe(
      "Only used with action 'create_pr'. Defaults to true when title or body is omitted — analyzes the real git diff to write the PR title and structured summary.",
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
      "Only used with action 'cli'. Everything that goes after gh on the command line, e.g. 'pr checks 12', 'run list --limit 5', 'release create v1.0.0 ./dist/app.zip'. Do not include the word 'gh' itself, and never pass a token yourself -- authentication and repo scoping are injected automatically for this session's connected repo.",
    ),
});

export type GithubCliToolInput = z.infer<typeof githubCliInputSchema>;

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
      "Take GitHub actions for this user: commit_and_push (commit and push all current uncommitted sandbox changes), create_pr (commit/push any pending changes, auto-summarize the real git diff into a clean structured PR title & body, open the PR, and attach it to this session), api (call any GitHub REST API endpoint), or cli (run an arbitrary authenticated `gh <args>` command).\n\nPrefer `create_pr` whenever opening a pull request for the connected repo — leave `title` and `body` omitted (or set `autoSummarize: true`) to automatically generate an accurate diff-grounded summary and immediately sync the PR badge into the session UI.",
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

      if (
        github.readOnly &&
        (input.action !== "api" || (input.method ?? "GET") !== "GET")
      ) {
        return {
          success: false,
          action: input.action,
          error:
            "Read-only PR review mode: use GitHub read tools, or start a separate fix chat.",
        };
      }

      const requestPath = input.path ?? "";
      const needsRepo =
        input.action === "commit_and_push" ||
        input.action === "create_pr" ||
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

      if (input.action === "create_pr") {
        if (!github.createPullRequest) {
          return {
            success: false,
            action: input.action,
            error: "Auto-summarized PR creation is not available in this host.",
          };
        }
        try {
          const result = await github.createPullRequest({
            title: input.title,
            body: input.body,
            baseBranch: input.baseBranch,
            draft: input.draft,
            autoSummarize: input.autoSummarize,
          });
          return {
            success: result.success,
            action: input.action,
            prNumber: result.prNumber,
            prUrl: result.prUrl,
            title: result.title,
            body: result.body,
            baseBranch: result.baseBranch,
            headBranch: result.headBranch,
            draft: result.draft,
            autoSummarized: result.autoSummarized,
            error: result.error,
          };
        } catch (error) {
          return {
            success: false,
            action: input.action,
            error:
              error instanceof Error ? error.message : "Failed to create PR",
          };
        }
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
