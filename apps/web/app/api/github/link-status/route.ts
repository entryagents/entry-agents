import { z } from "zod";
import { getServerSession } from "@/lib/session/get-server-session";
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

export type GitHubLinkState = "open" | "merged" | "closed";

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
          next: { revalidate: 60 },
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          state?: string;
          merged?: boolean;
          merged_at?: string | null;
        };
        if (link.kind === "pull" && (data.merged || data.merged_at)) {
          states[key] = "merged";
        } else if (data.state === "closed") {
          states[key] = "closed";
        } else if (data.state === "open") {
          states[key] = "open";
        }
      } catch {
        // Best-effort status hydration
      }
    }),
  );

  return Response.json(
    { states },
    { headers: { "Cache-Control": "private, max-age=60" } },
  );
}
