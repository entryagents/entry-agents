export type VercelReadyState =
  | "QUEUED"
  | "INITIALIZING"
  | "BUILDING"
  | "READY"
  | "ERROR"
  | "CANCELED";

export interface VercelDeployFile {
  file: string;
  data: string;
  encoding: "base64";
}

export interface VercelDeploymentSummary {
  id: string;
  name: string;
  url: string | null;
  inspectorUrl: string | null;
  readyState: VercelReadyState;
  readySubstate: string | null;
  target: "production" | "preview";
  createdAt: number;
  errorMessage: string | null;
}

export interface VercelBuildLogLine {
  id: string;
  created: number;
  text: string;
  type: string;
}

const VALID_READY_STATES = new Set<VercelReadyState>([
  "QUEUED",
  "INITIALIZING",
  "BUILDING",
  "READY",
  "ERROR",
  "CANCELED",
]);

export interface VercelTeamSummary {
  id: string;
  slug: string;
  name: string;
}

/** Sanitizes an arbitrary repo/session title into a valid Vercel project slug. */
export function sanitizeVercelProjectName(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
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
