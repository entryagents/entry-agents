import { z } from "zod";
import { getServerSession } from "@/lib/session/get-server-session";
import { verifyRepoAccess } from "@/lib/github/access";
import { withScopedInstallationOctokit } from "@/lib/github/app";
import { getUserGitHubToken } from "@/lib/github/token";

const linkItemSchema = z.object({
  owner: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  repo: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  kind: z.enum(["pull", "issues"]),
  number: z.number().int().positive(),
});

const requestSchema = z.object({
  links: z.array(linkItemSchema).max(25),
});

export type GitHubLinkState = "open" | "draft" | "merged" | "closed";

function classifyGitHubItemState(
  kind: "pull" | "issues",
  data: {
    state?: string;
    draft?: boolean;
    merged?: boolean;
    merged_at?: string | null;
  },
): GitHubLinkState | null {
  if (kind === "pull" && (data.merged || data.merged_at)) {
    return "merged";
  }
  if (data.state === "closed") {
    return "closed";
  }
  if (kind === "pull" && data.draft) {
    return "draft";
  }
  if (data.state === "open") {
    return "open";
  }
  return null;
}

export async function POST(req: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return Response.json({ states: {} }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }

  const token = await getUserGitHubToken(session.user.id).catch(() => null);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "entry-agents",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const states: Record<string, GitHubLinkState> = {};

  await Promise.all(
    parsed.data.links.map(async (link) => {
      const key = `${link.owner}/${link.repo}/${link.kind}/${link.number}`;
      try {
        const endpoint =
          link.kind === "pull"
            ? `https://api.github.com/repos/${link.owner}/${link.repo}/pulls/${link.number}`
            : `https://api.github.com/repos/${link.owner}/${link.repo}/issues/${link.number}`;
        const res = await fetch(endpoint, {
          headers,
          signal: AbortSignal.timeout(4000),
          cache: "no-store",
        });

        if (res.ok) {
          const data = (await res.json()) as {
            state?: string;
            draft?: boolean;
            merged?: boolean;
            merged_at?: string | null;
          };
          const classified = classifyGitHubItemState(link.kind, data);
          if (classified) {
            states[key] = classified;
            return;
          }
        }

        // Fallback to GitHub App installation token for private repos where
        // the user's OAuth token lacks repo scope.
        const access = await verifyRepoAccess({
          userId: session.user.id,
          owner: link.owner,
          repo: link.repo,
          requiredUserPermission: "read",
        }).catch(() => null);
        if (!access?.ok) {
          return;
        }
        const appResult = await withScopedInstallationOctokit({
          installationId: access.installationId,
          repositoryId: access.repositoryId,
          permissions:
            link.kind === "pull"
              ? { pull_requests: "read", metadata: "read" }
              : { issues: "read", metadata: "read" },
          operation: async (octokit) => {
            if (link.kind === "pull") {
              const { data } = await octokit.rest.pulls.get({
                owner: link.owner,
                repo: link.repo,
                pull_number: link.number,
              });
              return classifyGitHubItemState("pull", data);
            }
            const { data } = await octokit.rest.issues.get({
              owner: link.owner,
              repo: link.repo,
              issue_number: link.number,
            });
            return classifyGitHubItemState("issues", data);
          },
        }).catch(() => null);

        if (appResult) {
          states[key] = appResult;
        }
      } catch {
        // Best-effort status hydration
      }
    }),
  );

  return Response.json(
    { states },
    { headers: { "Cache-Control": "no-store" } },
  );
}
