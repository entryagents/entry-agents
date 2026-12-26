import { z } from "zod";
import {
  deleteInstallationsNotInList,
  upsertInstallation,
} from "@/lib/db/installations";
import { getGitHubUsernameStrict } from "./users";
import { GitHubSyncTransientError } from "./sync-transient-error";

const userInstallationSchema = z.object({
  id: z.number(),
  repository_selection: z.enum(["all", "selected"]),
  html_url: z.string().url().nullable().optional(),
  account: z.object({
    login: z.string(),
    type: z.string(),
  }),
});

const userInstallationsResponseSchema = z.object({
  installations: z.array(userInstallationSchema),
});

export class GitHubInstallationsSyncError extends Error {
  readonly status: number;
  readonly responseText: string;

  constructor(
    message: string,
    options: { status: number; responseText: string },
  ) {
    super(message);
    this.name = "GitHubInstallationsSyncError";
    this.status = options.status;
    this.responseText = options.responseText;
  }
}

const GITHUB_403_AUTH_ERROR_PATTERNS = [
  "bad credentials",
  "oauth access token has expired",
  "oauth token has expired",
  "this token has expired",
  "token is expired",
  "token is invalid",
  "token was revoked",
  "requires authentication",
  "must grant your oauth app access",
];

function isGitHubInstallations403AuthError(responseText: string): boolean {
  const normalizedResponseText = responseText.toLowerCase();

  return GITHUB_403_AUTH_ERROR_PATTERNS.some((pattern) =>
    normalizedResponseText.includes(pattern),
  );
}

export function isGitHubInstallationsAuthError(error: unknown): boolean {
  if (error instanceof GitHubInstallationsSyncError) {
    if (error.status === 401) {
      return true;
    }

    if (error.status === 403) {
      return isGitHubInstallations403AuthError(error.responseText);
    }

    return false;
  }

  if (!(error instanceof Error)) {
    return false;
  }

  const normalizedMessage = error.message.toLowerCase();

  return (
    normalizedMessage.includes(" 401 ") ||
    (normalizedMessage.includes(" 403 ") &&
      isGitHubInstallations403AuthError(normalizedMessage))
  );
}

function normalizeAccountType(type: string): "User" | "Organization" {
  return type === "Organization" ? "Organization" : "User";
}

function isSyncableInstallation(
  installation: z.infer<typeof userInstallationSchema>,
  personalAccountLogin: string,
): boolean {
  if (installation.account.type !== "User") {
    return true;
  }

  return (
    installation.account.login.toLowerCase() ===
    personalAccountLogin.trim().toLowerCase()
  );
}

function isTransientSyncError(error: unknown): boolean {
  if (isGitHubInstallationsAuthError(error)) {
    return false;
  }
  return true;
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve the GitHub username and sync installations in one call, retrying
 * transient failures (GitHub 5xx/429/timeouts -- e.g. an ongoing GitHub
 * outage) a few times before giving up. This replaces the old pattern of
 * "call getGitHubUsername, if it's null just skip the sync silently" that
 * existed in the OAuth-link and App-install callback routes: that pattern
 * couldn't distinguish "token is actually bad" from "GitHub hiccuped for a
 * second", so a single transient error meant an installation the user just
 * completed on GitHub's side was never recorded in our DB, later showing up
 * as a false "GitHub App not installed" error when starting a chat.
 *
 * Throws GitHubSyncTransientError if every retry still fails transiently
 * (callers should surface a "try again" message, not "reconnect/reinstall").
 * Returns null if the user genuinely has no valid token (real auth issue).
 */
export async function syncUserInstallationsWithRetry(
  userId: string,
  token: string,
  options: { attempts?: number; delayMs?: number; signal?: AbortSignal } = {},
): Promise<number | null> {
  const attempts = options.attempts ?? 3;
  const delayMs = options.delayMs ?? 500;

  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      options.signal?.throwIfAborted();
      const username = options.signal
        ? await getGitHubUsernameStrict(userId, options.signal)
        : await getGitHubUsernameStrict(userId);
      if (!username) {
        // Real auth failure (401/403) -- not transient, don't retry.
        return null;
      }
      return await syncUserInstallations(
        userId,
        token,
        username,
        options.signal,
      );
    } catch (error) {
      options.signal?.throwIfAborted();
      lastError = error;
      if (!isTransientSyncError(error)) {
        // Real auth failure surfaced via syncUserInstallations -- don't retry.
        return null;
      }
      if (attempt < attempts) {
        await delay(delayMs * attempt);
      }
    }
  }

  throw new GitHubSyncTransientError(
    `GitHub installation sync failed after ${attempts} attempts (transient)`,
    { cause: lastError },
  );
}

async function fetchUserInstallations(userToken: string, signal?: AbortSignal) {
  const installations: z.infer<typeof userInstallationSchema>[] = [];
  const perPage = 100;
  let page = 1;

  while (true) {
    signal?.throwIfAborted();
    const url = new URL("https://api.github.com/user/installations");
    url.searchParams.set("per_page", String(perPage));
    url.searchParams.set("page", String(page));

    const response = await fetch(url, {
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bearer ${userToken}`,
        Accept: "application/vnd.github.v3+json",
      },
    });

    if (!response.ok) {
      const responseText = await response.text();
      throw new GitHubInstallationsSyncError(
        `Failed to fetch GitHub installations page ${page}: ${response.status} ${responseText}`,
        {
          status: response.status,
          responseText,
        },
      );
    }

    const json = await response.json();
    const parsed = userInstallationsResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`Invalid GitHub installations response on page ${page}`);
    }

    const currentPageInstallations = parsed.data.installations;
    installations.push(...currentPageInstallations);

    if (currentPageInstallations.length < perPage) {
      break;
    }

    page += 1;
  }

  return installations;
}

async function fetchAppInstallationByUrl(
  url: string,
  appJwt: string,
  signal?: AbortSignal,
): Promise<z.infer<typeof userInstallationSchema> | null> {
  signal?.throwIfAborted();
  const response = await fetch(url, {
    ...(signal ? { signal } : {}),
    headers: {
      Authorization: `Bearer ${appJwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const responseText = await response.text();
    throw new GitHubInstallationsSyncError(
      `Failed to fetch GitHub App installation at ${url}: ${response.status} ${responseText}`,
      {
        status: response.status,
        responseText,
      },
    );
  }

  const json: unknown = await response.json();
  const parsed = userInstallationSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

const githubOrgListSchema = z.array(
  z.object({
    login: z.string(),
  }),
);

/**
 * Resolves GitHub App installations for users authenticated with a standalone
 * GitHub OAuth App (`gho_`) token, since GitHub's `/user/installations`
 * endpoint only accepts GitHub App user-to-server (`ghu_`) tokens.
 */
async function fetchUserInstallationsViaAppJwt(
  userToken: string,
  personalAccountLogin: string,
  signal?: AbortSignal,
): Promise<z.infer<typeof userInstallationSchema>[]> {
  const { getAppJwt, isGitHubAppConfigured } = await import("./app");
  if (!isGitHubAppConfigured()) {
    return [];
  }

  const appJwt = await getAppJwt();
  const found = new Map<number, z.infer<typeof userInstallationSchema>>();

  const personal = await fetchAppInstallationByUrl(
    `https://api.github.com/users/${encodeURIComponent(personalAccountLogin.trim())}/installation`,
    appJwt,
    signal,
  );
  if (personal) {
    found.set(personal.id, personal);
  }

  signal?.throwIfAborted();
  const orgsResponse = await fetch(
    "https://api.github.com/user/orgs?per_page=100",
    {
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bearer ${userToken}`,
        Accept: "application/vnd.github.v3+json",
      },
    },
  );

  if (orgsResponse.status === 401 || orgsResponse.status === 403) {
    const responseText = await orgsResponse.text();
    throw new GitHubInstallationsSyncError(
      `Failed to fetch GitHub user organizations: ${orgsResponse.status} ${responseText}`,
      {
        status: orgsResponse.status,
        responseText,
      },
    );
  }

  if (orgsResponse.ok) {
    const orgsJson: unknown = await orgsResponse.json();
    const parsedOrgs = githubOrgListSchema.safeParse(orgsJson);
    if (parsedOrgs.success) {
      const orgInstallations = await Promise.all(
        parsedOrgs.data.map((org) =>
          fetchAppInstallationByUrl(
            `https://api.github.com/orgs/${encodeURIComponent(org.login)}/installation`,
            appJwt,
            signal,
          ).catch(() => null),
        ),
      );
      signal?.throwIfAborted();
      for (const inst of orgInstallations) {
        if (inst) {
          found.set(inst.id, inst);
        }
      }
    }
  }

  return Array.from(found.values());
}

export async function syncUserInstallations(
  userId: string,
  userToken: string,
  personalAccountLogin: string,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const { isGitHubOAuthAppToken } = await import("./oauth-config");
  const installations = isGitHubOAuthAppToken(userToken)
    ? await fetchUserInstallationsViaAppJwt(
        userToken,
        personalAccountLogin,
        signal,
      )
    : await fetchUserInstallations(userToken, signal);
  signal?.throwIfAborted();
  const syncableInstallations = installations.filter((installation) =>
    isSyncableInstallation(installation, personalAccountLogin),
  );

  for (const installation of syncableInstallations) {
    signal?.throwIfAborted();
    await upsertInstallation({
      userId,
      installationId: installation.id,
      accountLogin: installation.account.login,
      accountType: normalizeAccountType(installation.account.type),
      repositorySelection: installation.repository_selection,
      installationUrl: installation.html_url ?? null,
    });
  }

  signal?.throwIfAborted();
  await deleteInstallationsNotInList(
    userId,
    syncableInstallations.map((installation) => installation.id),
  );

  return syncableInstallations.length;
}

export { GitHubSyncTransientError } from "./sync-transient-error";
