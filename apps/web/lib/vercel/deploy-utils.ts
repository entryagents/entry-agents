import type {
  DeployEnvironment,
  DeployVerifiedStatus,
  DeployVisibility,
} from "@/lib/deploy/provider";

export type VercelReadyState =
  | "QUEUED"
  | "INITIALIZING"
  | "BUILDING"
  | "READY"
  | "ERROR"
  | "CANCELED";

export type VercelDeploymentVisibility = DeployVisibility;
export type VercelVerifiedStatus = DeployVerifiedStatus;

export interface VercelDeployFile {
  file: string;
  data: string;
  encoding: "base64";
}

export interface VercelDeploymentSummary {
  id: string;
  name: string;
  /** Primary user-facing URL (public production domain or preview URL). */
  url: string | null;
  /** Immutable per-deployment URL returned by Vercel (`*.vercel.app`). */
  deploymentUrl?: string | null;
  aliases?: string[];
  inspectorUrl: string | null;
  readyState: VercelReadyState;
  readySubstate: string | null;
  target: DeployEnvironment;
  createdAt: number;
  errorMessage: string | null;
  verifiedStatus?: VercelVerifiedStatus;
}

export interface VercelBuildLogLine {
  id: string;
  created: number;
  text: string;
  type: string;
}

export interface VercelTeamSummary {
  id: string;
  slug: string;
  name: string;
}

export interface VercelSsoProtectionPayload {
  ssoProtection: null | { deploymentType: "all" };
}

export interface AnonymousUrlProbeResult {
  status: number | null;
  location: string | null;
  bodySnippet?: string | null;
  networkError?: boolean;
}

const VALID_READY_STATES = new Set<VercelReadyState>([
  "QUEUED",
  "INITIALIZING",
  "BUILDING",
  "READY",
  "ERROR",
  "CANCELED",
]);

/** Sanitizes an arbitrary repo/session title into a valid Vercel project slug. */
export function sanitizeVercelProjectName(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return slug || "entry-app";
}

/** Normalizes Vercel's `readyState` / `status` string into a known enum value. */
export function normalizeVercelReadyState(value: unknown): VercelReadyState {
  if (typeof value === "string") {
    const upper = value.toUpperCase() as VercelReadyState;
    if (VALID_READY_STATES.has(upper)) {
      return upper;
    }
  }
  return "QUEUED";
}

/** Normalizes a Vercel hostname (which often omits the scheme) into an https URL. */
export function normalizeVercelUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/**
 * Maps Entry's Public | Private visibility setting to the exact Vercel
 * `PATCH /v9/projects/{idOrName}` request body for `ssoProtection`.
 */
export function buildVercelSsoProtectionPayload(
  visibility: VercelDeploymentVisibility,
): VercelSsoProtectionPayload {
  if (visibility === "private") {
    return { ssoProtection: { deploymentType: "all" } };
  }
  return { ssoProtection: null };
}

/**
 * Interprets a Vercel `GET /v9/projects/{idOrName}` object to determine whether
 * Vercel Authentication (`ssoProtection`) is currently disabled (public) or
 * enabled (private).
 */
export function parseVercelVisibilityFromProject(
  project: Record<string, unknown> | null | undefined,
): VercelDeploymentVisibility {
  if (!project || typeof project !== "object") {
    return "public";
  }
  const sso = project.ssoProtection;
  if (sso && typeof sso === "object") {
    const deploymentType = (sso as Record<string, unknown>).deploymentType;
    if (typeof deploymentType === "string" && deploymentType.length > 0) {
      return "private";
    }
  }
  return "public";
}

/**
 * Detects whether an HTTP redirect `Location` header or navigated page URL
 * points to Vercel's Deployment Protection / SSO authentication flow.
 */
export function isVercelLoginRedirect(
  location: string | null | undefined,
): boolean {
  if (!location) return false;
  const normalized = location.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.includes("/_vercel/sso-api")) return true;
  try {
    const parsed = new URL(normalized, "https://example.vercel.app");
    const host = parsed.hostname;
    const path = parsed.pathname;
    if (
      (host === "vercel.com" || host.endsWith(".vercel.com")) &&
      (path.startsWith("/login") ||
        path.startsWith("/sso-api") ||
        path.startsWith("/signup") ||
        path.startsWith("/oauth"))
    ) {
      return true;
    }
  } catch {
    if (
      normalized.includes("vercel.com/login") ||
      normalized.includes("vercel.com/sso-api")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Detects whether an HTML response or browser page title is Vercel's login /
 * Deployment Protection interstitial rather than the user's deployed app.
 */
export function isVercelLoginHtml(
  bodyOrTitle: string | null | undefined,
): boolean {
  if (!bodyOrTitle) return false;
  const lower = bodyOrTitle.toLowerCase();
  return (
    lower.includes("login – vercel") ||
    lower.includes("login - vercel") ||
    lower.includes("vercel.com/sso-api") ||
    lower.includes("/_vercel/sso-api") ||
    (lower.includes("authentication required") && lower.includes("vercel"))
  );
}

/**
 * Derives the verified UI status (`building | live | failed | private`) from
 * Vercel's build state and an anonymous server-side HTTP probe.
 *
 * Status is NEVER assumed Live — a READY deployment requires a verified
 * non-login response, and any redirect to Vercel login or 401/403 yields
 * `"private"`.
 */
export function deriveVerifiedDeploymentStatus(input: {
  readyState: VercelReadyState;
  probe?: AnonymousUrlProbeResult | null;
  projectVisibility?: VercelDeploymentVisibility | null;
}): VercelVerifiedStatus {
  const { readyState, probe, projectVisibility } = input;

  if (
    readyState === "QUEUED" ||
    readyState === "INITIALIZING" ||
    readyState === "BUILDING"
  ) {
    return "building";
  }

  if (readyState === "ERROR" || readyState === "CANCELED") {
    return "failed";
  }

  // readyState === "READY"
  if (probe) {
    if (probe.networkError || probe.status === null) {
      return projectVisibility === "private" ? "private" : "failed";
    }

    if (probe.status === 401 || probe.status === 403) {
      return "private";
    }

    if (
      probe.status >= 300 &&
      probe.status < 400 &&
      isVercelLoginRedirect(probe.location)
    ) {
      return "private";
    }

    if (isVercelLoginHtml(probe.bodySnippet)) {
      return "private";
    }

    if (probe.status >= 200 && probe.status < 400) {
      return "live";
    }

    return "failed";
  }

  return projectVisibility === "private" ? "private" : "building";
}

/**
 * Resolves the primary user-facing URL for a deployment.
 *
 * For Production deployments, prefers the public production domain (custom
 * domain or `<project>.vercel.app` alias) instead of the private per-deployment
 * hash URL (`<project>-<hash>-<team>.vercel.app`) that Vercel locks behind SSO.
 * For Preview deployments, returns the deployment's preview URL.
 */
export function resolveDeploymentPublicUrl(params: {
  target: DeployEnvironment;
  projectName: string;
  deploymentUrl: string | null;
  aliases?: string[] | null;
  readyState?: VercelReadyState;
}): string | null {
  const cleanAliases: string[] = [];
  for (const rawAlias of params.aliases ?? []) {
    const normalized = normalizeVercelUrl(rawAlias);
    if (normalized) {
      cleanAliases.push(normalized);
    }
  }

  if (params.target === "production") {
    // 1. Prefer custom production domain (non-vercel.app) if assigned
    const customDomain = cleanAliases.find((u) => {
      try {
        return !new URL(u).hostname.endsWith(".vercel.app");
      } catch {
        return false;
      }
    });
    if (customDomain) return customDomain;

    // 2. Prefer exact canonical `<project>.vercel.app` alias
    const slug = sanitizeVercelProjectName(params.projectName);
    const canonicalHost = `${slug}.vercel.app`;
    const exactCanonical = cleanAliases.find((u) => {
      try {
        return new URL(u).hostname === canonicalHost;
      } catch {
        return false;
      }
    });
    if (exactCanonical) return exactCanonical;

    // 3. Prefer the shortest assigned alias (e.g. `<project>-<team>.vercel.app`
    //    rather than the longer per-commit hash URL)
    if (cleanAliases.length > 0) {
      const sorted = [...cleanAliases].sort((a, b) => a.length - b.length);
      if (sorted[0]) return sorted[0];
    }

    // 4. For a READY production deployment without alias array in payload,
    //    derive `https://<slug>.vercel.app` if we have a valid project slug
    if (params.readyState === "READY" && slug && slug !== "entry-app") {
      return `https://${canonicalHost}`;
    }
  }

  return params.deploymentUrl ?? cleanAliases[0] ?? null;
}

/** Extracts clean text lines from Vercel `/v3/deployments/{id}/events` payloads. */
export function parseVercelBuildEvents(raw: unknown): VercelBuildLogLine[] {
  if (!Array.isArray(raw)) return [];
  const lines: VercelBuildLogLine[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const payload =
      rec.payload && typeof rec.payload === "object"
        ? (rec.payload as Record<string, unknown>)
        : null;
    const text =
      (typeof rec.text === "string" && rec.text) ||
      (typeof payload?.text === "string" && payload.text) ||
      "";
    const cleaned = text.trimEnd();
    if (!cleaned) continue;
    lines.push({
      id:
        typeof rec.id === "string"
          ? rec.id
          : typeof rec.serial === "string"
            ? rec.serial
            : `${i}`,
      created: typeof rec.created === "number" ? rec.created : Date.now(),
      text: cleaned,
      type: typeof rec.type === "string" ? rec.type : "stdout",
    });
  }
  return lines;
}
