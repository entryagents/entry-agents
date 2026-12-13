import "server-only";

import type { Sandbox } from "@entry-agents/sandbox";
import {
  type AnonymousUrlProbeResult,
  buildVercelSsoProtectionPayload,
  deriveVerifiedDeploymentStatus,
  isVercelLoginHtml,
  isVercelLoginRedirect,
  normalizeVercelReadyState,
  normalizeVercelUrl,
  parseVercelBuildEvents,
  parseVercelVisibilityFromProject,
  resolveDeploymentPublicUrl,
  sanitizeVercelProjectName,
  type VercelBuildLogLine,
  type VercelDeployFile,
  type VercelDeploymentSummary,
  type VercelDeploymentVisibility,
  type VercelReadyState,
  type VercelTeamSummary,
  type VercelVerifiedStatus,
} from "./deploy-utils";
import {
  getUserVercelToken,
  isVercelAuthFailure,
  refreshUserVercelToken,
} from "./token";

export {
  buildVercelSsoProtectionPayload,
  deriveVerifiedDeploymentStatus,
  normalizeVercelReadyState,
  normalizeVercelUrl,
  parseVercelBuildEvents,
  parseVercelVisibilityFromProject,
  resolveDeploymentPublicUrl,
  sanitizeVercelProjectName,
  type AnonymousUrlProbeResult,
  type VercelBuildLogLine,
  type VercelDeployFile,
  type VercelDeploymentSummary,
  type VercelDeploymentVisibility,
  type VercelReadyState,
  type VercelTeamSummary,
  type VercelVerifiedStatus,
};

const VERCEL_API_BASE = "https://api.vercel.com";

async function fetchWithVercelAuth(params: {
  userId: string;
  url: string;
  init?: RequestInit;
}): Promise<
  { response: Response; token: string } | { error: string; status: number }
> {
  let token =
    (await getUserVercelToken(params.userId)) ??
    (await refreshUserVercelToken(params.userId));
  if (!token) {
    return {
      error: "Your Vercel session expired — reconnect in Settings → Accounts",
      status: 401,
    };
  }

  const run = (bearer: string) =>
    fetch(params.url, {
      ...params.init,
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        ...params.init?.headers,
      },
      cache: "no-store",
    });

  let response = await run(token);
  if (isVercelAuthFailure({ status: response.status })) {
    const refreshed = await refreshUserVercelToken(params.userId);
    if (refreshed) {
      token = refreshed;
      response = await run(token);
    }
  }

  return { response, token };
}

/**
 * Reads deployable source files from the sandbox working directory as base64
 * payloads for Vercel's inline `POST /v13/deployments` API. Excludes dependency
 * and build directories and caps individual files (2 MB) and total size (20 MB).
 */
export async function collectWorkspaceFilesForDeploy(
  sandbox: Sandbox,
): Promise<VercelDeployFile[]> {
  const script = `
const fs = require("fs");
const path = require("path");
const root = process.cwd();
const IGNORE = new Set([
  ".git", "node_modules", ".next", ".nuxt", ".turbo", ".vercel",
  "dist", "build", "out", ".cache", ".venv", "venv", "__pycache__",
  "coverage", ".pnpm-store", ".DS_Store"
]);
const MAX_FILE = 2 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024;
const MAX_COUNT = 800;
let total = 0;
const files = [];

function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (files.length >= MAX_COUNT || total >= MAX_TOTAL) return;
    if (IGNORE.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.size > MAX_FILE || total + stat.size > MAX_TOTAL) continue;
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (!rel || rel.startsWith(".env")) continue;
      try {
        const data = fs.readFileSync(full).toString("base64");
        total += stat.size;
        files.push({ file: rel, data, encoding: "base64" });
      } catch {}
    }
  }
}
walk(root);
process.stdout.write(JSON.stringify(files));
`;

  const b64 = Buffer.from(script, "utf8").toString("base64");
  const result = await sandbox.exec(
    `printf '%s' '${b64}' | base64 -d | node`,
    sandbox.workingDirectory,
    45_000,
  );
  if (!result.success) {
    throw new Error(
      `Could not read workspace files for deployment: ${(result.stderr || "unknown error").trim().slice(0, 240)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout || "[]");
  } catch {
    throw new Error("Could not parse workspace file list for deployment");
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("Workspace has no deployable files yet");
  }

  return parsed as VercelDeployFile[];
}

function extractAliases(data: Record<string, unknown>): string[] {
  const result: string[] = [];
  if (Array.isArray(data.alias)) {
    for (const item of data.alias) {
      if (typeof item === "string" && item.trim()) result.push(item.trim());
    }
  }
  if (Array.isArray(data.aliases)) {
    for (const item of data.aliases) {
      if (typeof item === "string" && item.trim()) result.push(item.trim());
    }
  }
  if (typeof data.productionUrl === "string" && data.productionUrl.trim()) {
    result.unshift(data.productionUrl.trim());
  }
  return Array.from(new Set(result));
}

function parseDeploymentSummary(
  data: Record<string, unknown>,
  fallbackName: string,
  fallbackTarget: "production" | "preview",
  projectDomains?: string[],
): VercelDeploymentSummary {
  const errObj =
    data.error && typeof data.error === "object"
      ? (data.error as Record<string, unknown>)
      : null;
  const errorMessage =
    (typeof data.errorMessage === "string" && data.errorMessage) ||
    (typeof errObj?.message === "string" && errObj.message) ||
    null;

  const name = typeof data.name === "string" ? data.name : fallbackName;
  const readyState = normalizeVercelReadyState(data.readyState ?? data.status);
  const target: "production" | "preview" =
    data.target === "production" ? "production" : fallbackTarget;
  const deploymentUrl = normalizeVercelUrl(data.url);
  const aliases = [
    ...extractAliases(data),
    ...(target === "production" ? (projectDomains ?? []) : []),
  ];
  const publicUrl = resolveDeploymentPublicUrl({
    target,
    projectName: name,
    deploymentUrl,
    aliases,
    readyState,
  });

  return {
    id: typeof data.id === "string" ? data.id : "",
    name,
    url: publicUrl,
    deploymentUrl,
    aliases,
    inspectorUrl:
      typeof data.inspectorUrl === "string" ? data.inspectorUrl : null,
    readyState,
    readySubstate:
      typeof data.readySubstate === "string" ? data.readySubstate : null,
    target,
    createdAt: typeof data.createdAt === "number" ? data.createdAt : Date.now(),
    errorMessage,
  };
}

function extractAutomationBypassSecret(
  protectionBypass: unknown,
): string | null {
  if (!protectionBypass || typeof protectionBypass !== "object") {
    return null;
  }
  for (const [secret, meta] of Object.entries(
    protectionBypass as Record<string, unknown>,
  )) {
    if (!secret || typeof meta !== "object" || meta === null) continue;
    const scope = (meta as Record<string, unknown>).scope;
    if (scope === "automation-bypass") {
      return secret;
    }
  }
  return null;
}

export interface VercelProjectProtectionInfo {
  exists: boolean;
  projectId: string | null;
  visibility: VercelDeploymentVisibility;
  /** Strictly server-side secret; NEVER serialize to API responses. */
  protectionBypassSecret: string | null;
  productionDomains: string[];
}

/**
 * Fetches the authoritative Vercel project settings (SSO deployment protection,
 * production alias domains, and any existing Protection Bypass for Automation
 * secret).
 */
export async function getVercelProjectProtection(params: {
  userId: string;
  projectName: string;
  teamId?: string | null;
}): Promise<VercelProjectProtectionInfo> {
  const slug = sanitizeVercelProjectName(params.projectName);
  const qs = new URLSearchParams();
  if (params.teamId) {
    qs.set("teamId", params.teamId);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";

  const authFetch = await fetchWithVercelAuth({
    userId: params.userId,
    url: `${VERCEL_API_BASE}/v9/projects/${encodeURIComponent(slug)}${suffix}`,
  });
  if ("error" in authFetch || !authFetch.response.ok) {
    return {
      exists: false,
      projectId: null,
      visibility: "public",
      protectionBypassSecret: null,
      productionDomains: [],
    };
  }

  const data = (await authFetch.response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!data) {
    return {
      exists: false,
      projectId: null,
      visibility: "public",
      protectionBypassSecret: null,
      productionDomains: [],
    };
  }

  const productionDomains: string[] = [];
  const targets =
    data.targets && typeof data.targets === "object"
      ? (data.targets as Record<string, unknown>)
      : null;
  const prodTarget =
    targets?.production && typeof targets.production === "object"
      ? (targets.production as Record<string, unknown>)
      : null;
  if (Array.isArray(prodTarget?.alias)) {
    for (const a of prodTarget.alias) {
      if (typeof a === "string" && a.trim()) productionDomains.push(a.trim());
    }
  }

  return {
    exists: true,
    projectId: typeof data.id === "string" ? data.id : null,
    visibility: parseVercelVisibilityFromProject(data),
    protectionBypassSecret: extractAutomationBypassSecret(
      data.protectionBypass,
    ),
    productionDomains,
  };
}

/**
 * Updates Vercel Authentication (Deployment Protection) for a project via
 * `PATCH /v9/projects/{idOrName}`.
 * - `"public"`  → `{ ssoProtection: null }`
 * - `"private"` → `{ ssoProtection: { deploymentType: "all" } }`
 */
export async function updateVercelProjectVisibility(params: {
  userId: string;
  projectName: string;
  teamId?: string | null;
  visibility: VercelDeploymentVisibility;
}): Promise<{ visibility: VercelDeploymentVisibility }> {
  const slug = sanitizeVercelProjectName(params.projectName);
  const qs = new URLSearchParams();
  if (params.teamId) {
    qs.set("teamId", params.teamId);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";

  const authFetch = await fetchWithVercelAuth({
    userId: params.userId,
    url: `${VERCEL_API_BASE}/v9/projects/${encodeURIComponent(slug)}${suffix}`,
    init: {
      method: "PATCH",
      body: JSON.stringify(buildVercelSsoProtectionPayload(params.visibility)),
    },
  });

  if ("error" in authFetch) {
    throw new Error(authFetch.error);
  }

  const rawText = await authFetch.response.text();
  if (!authFetch.response.ok) {
    let msg = `Could not update Vercel deployment protection (HTTP ${authFetch.response.status})`;
    try {
      const parsed = JSON.parse(rawText) as {
        error?: { message?: string };
      };
      if (parsed?.error?.message) {
        msg = parsed.error.message;
      }
    } catch {
      if (rawText.trim()) msg = rawText.trim().slice(0, 220);
    }
    throw new Error(msg);
  }

  try {
    const updated = JSON.parse(rawText) as Record<string, unknown>;
    return { visibility: parseVercelVisibilityFromProject(updated) };
  } catch {
    return { visibility: params.visibility };
  }
}

/**
 * Retrieves an existing Protection Bypass for Automation secret for a private
 * project or generates one via `PATCH /v1/projects/{idOrName}/protection-bypass`.
 * Kept strictly server-side for thumbnail capture only.
 */
export async function ensureVercelProtectionBypassSecret(params: {
  userId: string;
  projectName: string;
  teamId?: string | null;
}): Promise<string | null> {
  const existing = await getVercelProjectProtection(params);
  if (existing.protectionBypassSecret) {
    return existing.protectionBypassSecret;
  }
  if (!existing.exists) {
    return null;
  }

  const slug = sanitizeVercelProjectName(params.projectName);
  const qs = new URLSearchParams();
  if (params.teamId) {
    qs.set("teamId", params.teamId);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";

  const authFetch = await fetchWithVercelAuth({
    userId: params.userId,
    url: `${VERCEL_API_BASE}/v1/projects/${encodeURIComponent(slug)}/protection-bypass${suffix}`,
    init: {
      method: "PATCH",
      body: JSON.stringify({
        generate: {
          note: "Entry server-side preview capture",
        },
      }),
    },
  });
  if ("error" in authFetch || !authFetch.response.ok) {
    return null;
  }

  const data = (await authFetch.response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  return extractAutomationBypassSecret(data?.protectionBypass);
}

/**
 * Performs an anonymous server-side HTTP GET (no cookies, no auth headers,
 * `redirect: "manual"`) to verify whether a deployment URL is publicly
 * reachable (`live`) or gated behind Vercel Authentication (`private`).
 */
export async function probeDeploymentAnonymously(
  url: string,
): Promise<AnonymousUrlProbeResult> {
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      headers: {
        "user-agent": "Entry-Deploy-Verify/1.0",
        accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      },
      signal: AbortSignal.timeout(8_000),
    });

    const location = res.headers.get("location");
    let bodySnippet: string | null = null;
    if (res.status === 200 || res.status === 401 || res.status === 403) {
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("text/html") || contentType === "") {
        const text = await res.text().catch(() => "");
        bodySnippet = text.slice(0, 4096);
      }
    }

    return {
      status: res.status,
      location,
      bodySnippet,
    };
  } catch {
    return {
      status: null,
      location: null,
      networkError: true,
    };
  }
}

/** Lists Vercel teams accessible to the user's connected Vercel OAuth token. */
export async function listVercelTeams(
  userId: string,
): Promise<VercelTeamSummary[]> {
  const authFetch = await fetchWithVercelAuth({
    userId,
    url: `${VERCEL_API_BASE}/v2/teams?limit=20`,
  });
  if ("error" in authFetch || !authFetch.response.ok) {
    return [];
  }

  const data = (await authFetch.response.json().catch(() => null)) as {
    teams?: Array<{ id?: string; slug?: string; name?: string }>;
  } | null;
  if (!Array.isArray(data?.teams)) {
    return [];
  }

  return data.teams
    .filter((t): t is { id: string; slug?: string; name?: string } =>
      Boolean(typeof t.id === "string" && t.id),
    )
    .map((t) => ({
      id: t.id,
      slug: typeof t.slug === "string" && t.slug ? t.slug : t.id,
      name:
        typeof t.name === "string" && t.name
          ? t.name
          : typeof t.slug === "string" && t.slug
            ? t.slug
            : t.id,
    }));
}

async function postVercelDeploymentAttempt(params: {
  userId: string;
  name: string;
  teamId?: string | null;
  target: "production" | "preview";
  files: VercelDeployFile[];
}): Promise<
  | {
      ok: true;
      deployment: VercelDeploymentSummary;
      usedTeamId: string | null;
    }
  | { ok: false; status: number; message: string }
> {
  const query = new URLSearchParams({
    skipAutoDetectionConfirmation: "1",
    forceNew: "1",
  });
  if (params.teamId) {
    query.set("teamId", params.teamId);
  }

  const authFetch = await fetchWithVercelAuth({
    userId: params.userId,
    url: `${VERCEL_API_BASE}/v13/deployments?${query.toString()}`,
    init: {
      method: "POST",
      body: JSON.stringify({
        name: params.name,
        files: params.files,
        ...(params.target === "production" ? { target: "production" } : {}),
      }),
    },
  });

  if ("error" in authFetch) {
    return { ok: false, status: authFetch.status, message: authFetch.error };
  }

  const rawText = await authFetch.response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    // Non-JSON error body handled below
  }

  if (!authFetch.response.ok) {
    const errObj =
      json.error && typeof json.error === "object"
        ? (json.error as Record<string, unknown>)
        : null;
    const msg =
      (typeof errObj?.message === "string" && errObj.message) ||
      rawText.slice(0, 240) ||
      `Vercel API returned HTTP ${authFetch.response.status}`;
    return { ok: false, status: authFetch.response.status, message: msg };
  }

  return {
    ok: true,
    deployment: parseDeploymentSummary(json, params.name, params.target),
    usedTeamId: params.teamId ?? null,
  };
}

/** Triggers a 1-click deployment to the user's Vercel account and applies project visibility. */
export async function createVercelDeployment(params: {
  userId: string;
  projectName: string;
  teamId?: string | null;
  target: "production" | "preview";
  visibility?: VercelDeploymentVisibility;
  files: VercelDeployFile[];
}): Promise<{
  deployment: VercelDeploymentSummary;
  usedTeamId: string | null;
  visibilityError: string | null;
}> {
  const name = sanitizeVercelProjectName(params.projectName);
  let deployed: {
    deployment: VercelDeploymentSummary;
    usedTeamId: string | null;
  } | null = null;

  const firstAttempt = await postVercelDeploymentAttempt({
    userId: params.userId,
    name,
    teamId: params.teamId,
    target: params.target,
    files: params.files,
  });

  if (firstAttempt.ok) {
    deployed = {
      deployment: firstAttempt.deployment,
      usedTeamId: firstAttempt.usedTeamId,
    };
  } else {
    const isScopeAuthError =
      firstAttempt.status === 403 &&
      /scope|re-authenticate|not authorized/i.test(firstAttempt.message);

    if (isScopeAuthError && !params.teamId) {
      const teams = await listVercelTeams(params.userId);
      for (const team of teams) {
        const retry = await postVercelDeploymentAttempt({
          userId: params.userId,
          name,
          teamId: team.id,
          target: params.target,
          files: params.files,
        });
        if (retry.ok) {
          deployed = {
            deployment: retry.deployment,
            usedTeamId: retry.usedTeamId,
          };
          break;
        }
      }
    }

    if (!deployed) {
      throw new Error(firstAttempt.message);
    }
  }

  // Apply the requested visibility (`public` => ssoProtection: null,
  // `private` => ssoProtection: { deploymentType: "all" }) immediately so new
  // projects don't stay gated behind Vercel Authentication when Public is chosen.
  let visibilityError: string | null = null;
  const desiredVisibility = params.visibility ?? "public";
  try {
    await updateVercelProjectVisibility({
      userId: params.userId,
      projectName: deployed.deployment.name || name,
      teamId: deployed.usedTeamId,
      visibility: desiredVisibility,
    });
  } catch (err) {
    visibilityError =
      err instanceof Error
        ? err.message
        : "Could not update Vercel deployment visibility";
  }

  return {
    deployment: {
      ...deployed.deployment,
      verifiedStatus: deriveVerifiedDeploymentStatus({
        readyState: deployed.deployment.readyState,
        probe: null,
        projectVisibility: desiredVisibility,
      }),
    },
    usedTeamId: deployed.usedTeamId,
    visibilityError,
  };
}

/** Fetches live deployment status + recent build events from Vercel. */
export async function getVercelDeploymentStatus(params: {
  userId: string;
  deploymentId: string;
  teamId?: string | null;
  includeLogs?: boolean;
  projectDomains?: string[];
  projectVisibility?: VercelDeploymentVisibility;
}): Promise<{
  deployment: VercelDeploymentSummary;
  logs: VercelBuildLogLine[];
}> {
  const query = new URLSearchParams();
  if (params.teamId) {
    query.set("teamId", params.teamId);
  }
  const suffix = query.toString() ? `?${query.toString()}` : "";

  const authFetch = await fetchWithVercelAuth({
    userId: params.userId,
    url: `${VERCEL_API_BASE}/v13/deployments/${encodeURIComponent(params.deploymentId)}${suffix}`,
  });

  if ("error" in authFetch) {
    throw new Error(authFetch.error);
  }
  if (!authFetch.response.ok) {
    const text = await authFetch.response.text().catch(() => "");
    throw new Error(
      `Could not fetch deployment status (HTTP ${authFetch.response.status}): ${text.slice(0, 180)}`,
    );
  }

  const data = (await authFetch.response.json()) as Record<string, unknown>;
  const deployment = parseDeploymentSummary(
    data,
    "entry-app",
    "production",
    params.projectDomains,
  );

  // Verify live reachability anonymously whenever Vercel reports READY.
  let probe: AnonymousUrlProbeResult | null = null;
  if (deployment.readyState === "READY" && deployment.url) {
    probe = await probeDeploymentAnonymously(deployment.url);
  }
  deployment.verifiedStatus = deriveVerifiedDeploymentStatus({
    readyState: deployment.readyState,
    probe,
    projectVisibility: params.projectVisibility ?? null,
  });

  let logs: VercelBuildLogLine[] = [];
  if (params.includeLogs) {
    const eventsQuery = new URLSearchParams({
      limit: "40",
      direction: "backward",
    });
    if (params.teamId) {
      eventsQuery.set("teamId", params.teamId);
    }
    const eventsRes = await fetch(
      `${VERCEL_API_BASE}/v3/deployments/${encodeURIComponent(params.deploymentId)}/events?${eventsQuery.toString()}`,
      {
        headers: { Authorization: `Bearer ${authFetch.token}` },
        cache: "no-store",
      },
    ).catch(() => null);

    if (eventsRes?.ok) {
      const eventsJson = await eventsRes.json().catch(() => []);
      logs = parseVercelBuildEvents(eventsJson).toReversed();
    }
  }

  return { deployment, logs };
}

/**
 * Lists recent deployments for a Vercel project so both Production and Preview
 * tabs immediately hydrate live status and up to 3 recent deployments each.
 */
export async function listRecentVercelDeployments(params: {
  userId: string;
  projectName: string;
  teamId?: string | null;
  limit?: number;
  projectDomains?: string[];
}): Promise<VercelDeploymentSummary[]> {
  const qs = new URLSearchParams({
    app: sanitizeVercelProjectName(params.projectName),
    limit: String(Math.min(12, Math.max(1, params.limit ?? 10))),
  });
  if (params.teamId) {
    qs.set("teamId", params.teamId);
  }

  const authFetch = await fetchWithVercelAuth({
    userId: params.userId,
    url: `${VERCEL_API_BASE}/v6/deployments?${qs.toString()}`,
  });
  if ("error" in authFetch || !authFetch.response.ok) {
    return [];
  }

  const data = (await authFetch.response.json().catch(() => null)) as {
    deployments?: Record<string, unknown>[];
  } | null;
  if (!Array.isArray(data?.deployments)) {
    return [];
  }

  return data.deployments.map((item) => {
    const normalized: Record<string, unknown> = {
      ...item,
      id: item.uid ?? item.id,
      readyState: item.readyState ?? item.state,
      createdAt: item.created ?? item.createdAt,
    };
    const target = item.target === "production" ? "production" : "preview";
    return parseDeploymentSummary(
      normalized,
      params.projectName,
      target,
      params.projectDomains,
    );
  });
}

/**
 * Captures a crisp 16:9 static JPEG thumbnail of a deployment URL server-side
 * using an isolated `agent-browser` session.
 *
 * - For Private deployments, passes the Protection Bypass for Automation secret
 *   ONLY to the server-side capture request (never returned to the browser).
 * - Inspects the final URL and title before returning: if Chrome landed on
 *   Vercel's login wall, discards the image and returns `null` so no state
 *   ever displays Vercel's login page as a preview.
 */
export async function captureDeploymentPreviewImage(
  sandbox: Sandbox,
  url: string,
  options?: { bypassSecret?: string | null },
): Promise<{ image: string; mimeType: "image/jpeg" | "image/png" } | null> {
  let captureUrl = url;
  if (options?.bypassSecret) {
    try {
      const parsed = new URL(url);
      parsed.searchParams.set(
        "x-vercel-protection-bypass",
        options.bypassSecret,
      );
      parsed.searchParams.set("x-vercel-set-bypass-cookie", "true");
      captureUrl = parsed.toString();
    } catch {
      return null;
    }
  }

  const quotedUrl = `'${captureUrl.replaceAll("'", `'"'"'`)}'`;
  const jpg = "/tmp/entry-deploy-preview.jpg";
  const png = "/tmp/entry-deploy-preview.png";
  const sessionFlag = "--session deploy-preview";
  const ab = `AGENT_BROWSER_ARGS='--no-sandbox,--disable-dev-shm-usage,--hide-scrollbars' agent-browser ${sessionFlag}`;

  const cmd = [
    `${ab} set viewport 1280 720 >/dev/null 2>&1 || true`,
    `${ab} open ${quotedUrl} >/dev/null`,
    `(timeout 6 ${ab} wait --load networkidle >/dev/null 2>&1 || sleep 0.8)`,
    `FINAL_URL=$(${ab} get url 2>/dev/null || true)`,
    `FINAL_TITLE=$(${ab} get title 2>/dev/null || true)`,
    `printf 'META_URL:%s\\nMETA_TITLE:%s\\n' "$FINAL_URL" "$FINAL_TITLE"`,
    `((${ab} screenshot --screenshot-format jpeg --screenshot-quality 82 ${jpg} >/dev/null 2>&1 && printf 'image/jpeg\\n' && base64 -w0 ${jpg}) || (${ab} screenshot ${png} >/dev/null && printf 'image/png\\n' && base64 -w0 ${png}))`,
  ].join(" && ");

  const res = await sandbox
    .exec(cmd, sandbox.workingDirectory, 35_000)
    .catch(() => null);
  if (!res?.success || !res.stdout) return null;

  const lines = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let finalUrl = "";
  let finalTitle = "";
  const rest: string[] = [];
  for (const line of lines) {
    if (line.startsWith("META_URL:")) {
      finalUrl = line.slice("META_URL:".length);
    } else if (line.startsWith("META_TITLE:")) {
      finalTitle = line.slice("META_TITLE:".length);
    } else {
      rest.push(line);
    }
  }

  // Never return a screenshot of Vercel's authentication/login page.
  if (isVercelLoginRedirect(finalUrl) || isVercelLoginHtml(finalTitle)) {
    return null;
  }

  const mimeType =
    rest[0] === "image/jpeg" || rest[0] === "image/png"
      ? rest[0]
      : "image/jpeg";
  const image = rest[0] === mimeType ? rest[1] : rest[0];
  if (!image || image.length < 100 || !/^[A-Za-z0-9+/=]+$/.test(image)) {
    return null;
  }
  return { image, mimeType };
}
