import "server-only";

import type { Sandbox } from "@entry-agents/sandbox";
import {
  normalizeVercelReadyState,
  normalizeVercelUrl,
  parseVercelBuildEvents,
  sanitizeVercelProjectName,
  type VercelBuildLogLine,
  type VercelDeployFile,
  type VercelDeploymentSummary,
  type VercelReadyState,
  type VercelTeamSummary,
} from "./deploy-utils";
import {
  getUserVercelToken,
  isVercelAuthFailure,
  refreshUserVercelToken,
} from "./token";

export {
  normalizeVercelReadyState,
  normalizeVercelUrl,
  parseVercelBuildEvents,
  sanitizeVercelProjectName,
  type VercelBuildLogLine,
  type VercelDeployFile,
  type VercelDeploymentSummary,
  type VercelReadyState,
  type VercelTeamSummary,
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

function parseDeploymentSummary(
  data: Record<string, unknown>,
  fallbackName: string,
  fallbackTarget: "production" | "preview",
): VercelDeploymentSummary {
  const errObj =
    data.error && typeof data.error === "object"
      ? (data.error as Record<string, unknown>)
      : null;
  const errorMessage =
    (typeof data.errorMessage === "string" && data.errorMessage) ||
    (typeof errObj?.message === "string" && errObj.message) ||
    null;

  return {
    id: typeof data.id === "string" ? data.id : "",
    name: typeof data.name === "string" ? data.name : fallbackName,
    url: normalizeVercelUrl(data.url),
    inspectorUrl:
      typeof data.inspectorUrl === "string" ? data.inspectorUrl : null,
    readyState: normalizeVercelReadyState(data.readyState ?? data.status),
    readySubstate:
      typeof data.readySubstate === "string" ? data.readySubstate : null,
    target: data.target === "production" ? "production" : fallbackTarget,
    createdAt: typeof data.createdAt === "number" ? data.createdAt : Date.now(),
    errorMessage,
  };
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
  | { ok: true; deployment: VercelDeploymentSummary }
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
  };
}

/** Triggers a 1-click deployment to the user's Vercel account. */
export async function createVercelDeployment(params: {
  userId: string;
  projectName: string;
  teamId?: string | null;
  target: "production" | "preview";
  files: VercelDeployFile[];
}): Promise<VercelDeploymentSummary> {
  const name = sanitizeVercelProjectName(params.projectName);
  const firstAttempt = await postVercelDeploymentAttempt({
    userId: params.userId,
    name,
    teamId: params.teamId,
    target: params.target,
    files: params.files,
  });

  if (firstAttempt.ok) {
    return firstAttempt.deployment;
  }

  // If the default personal scope was not authorized on the Vercel OAuth
  // consent screen, automatically try the user's authorized Vercel team(s).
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
        return retry.deployment;
      }
    }
  }

  throw new Error(firstAttempt.message);
}

/** Fetches live deployment status + recent build events from Vercel. */
export async function getVercelDeploymentStatus(params: {
  userId: string;
  deploymentId: string;
  teamId?: string | null;
  includeLogs?: boolean;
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
  const deployment = parseDeploymentSummary(data, "entry-app", "production");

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
 * Lists recent deployments for a Vercel project so the workspace deploy panel
 * immediately hydrates live status and history across reloads.
 */
export async function listRecentVercelDeployments(params: {
  userId: string;
  projectName: string;
  teamId?: string | null;
  limit?: number;
}): Promise<VercelDeploymentSummary[]> {
  const qs = new URLSearchParams({
    app: sanitizeVercelProjectName(params.projectName),
    limit: String(Math.min(10, Math.max(1, params.limit ?? 4))),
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
    return parseDeploymentSummary(normalized, params.projectName, target);
  });
}

/**
 * Captures a crisp 16:9 JPEG thumbnail of a live Vercel deployment URL using
 * `agent-browser` inside the session sandbox. Returns null on best-effort failure.
 */
export async function captureDeploymentPreviewImage(
  sandbox: Sandbox,
  url: string,
): Promise<{ image: string; mimeType: "image/jpeg" | "image/png" } | null> {
  const quotedUrl = `'${url.replaceAll("'", `'"'"'`)}'`;
  const jpg = "/tmp/entry-deploy-preview.jpg";
  const png = "/tmp/entry-deploy-preview.png";
  const ab =
    "AGENT_BROWSER_ARGS='--no-sandbox,--disable-dev-shm-usage' agent-browser";
  const cmd = [
    `${ab} set viewport 1280 720 >/dev/null 2>&1 || true`,
    `${ab} open ${quotedUrl} >/dev/null`,
    `(timeout 6 ${ab} wait --load networkidle >/dev/null 2>&1 || sleep 0.8)`,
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
  const mimeType =
    lines[0] === "image/jpeg" || lines[0] === "image/png"
      ? lines[0]
      : "image/jpeg";
  const image = lines[0] === mimeType ? lines[1] : lines[0];
  if (!image || image.length < 100 || !/^[A-Za-z0-9+/=]+$/.test(image)) {
    return null;
  }
  return { image, mimeType };
}
