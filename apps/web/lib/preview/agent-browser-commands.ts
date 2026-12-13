import { z } from "zod";

export const agentBrowserOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("frame") }),
  z.object({ op: z.literal("open"), url: z.string().min(1).max(2048) }),
  z.object({
    op: z.literal("click"),
    x: z.number().min(0).max(10_000),
    y: z.number().min(0).max(10_000),
  }),
  z.object({
    op: z.literal("dblclick"),
    x: z.number().min(0).max(10_000),
    y: z.number().min(0).max(10_000),
  }),
  z.object({
    op: z.literal("scroll"),
    x: z.number().min(0).max(10_000),
    y: z.number().min(0).max(10_000),
    dy: z.number().min(-5000).max(5000),
  }),
  z.object({ op: z.literal("type"), text: z.string().min(1).max(500) }),
  z.object({
    op: z.literal("press"),
    key: z.string().regex(/^[A-Za-z0-9+]{1,32}$/),
  }),
  z.object({
    op: z.literal("nav"),
    dir: z.enum(["back", "forward", "reload"]),
  }),
  z.object({ op: z.literal("console") }),
  z.object({
    op: z.literal("set_device"),
    preset: z.enum(["desktop", "tablet", "mobile"]),
  }),
]);

export type AgentBrowserOp = z.infer<typeof agentBrowserOpSchema>;

export const LIVE_FRAME_JPG = "/tmp/entry-live-frame.jpg";
export const LIVE_FRAME_PNG = "/tmp/entry-live-frame.png";
const FRAME_META_DELIM = "___ENTRY_FRAME_META___";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Normalizes user input to an http(s) URL, or null when it is not navigable. */
export function normalizeAgentBrowserUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

/**
 * Captures a single frame as fast JPEG (on newer agent-browser) with automatic
 * fallback to standard PNG (on older agent-browser versions), followed by the
 * current URL. Never silently swallows errors if both screenshot modes fail.
 */
const CAPTURE_FRAME_CMD = [
  `(agent-browser screenshot --screenshot-format jpeg --screenshot-quality 90 ${LIVE_FRAME_JPG} >/dev/null 2>&1 && printf 'image/jpeg\\n' && base64 -w0 ${LIVE_FRAME_JPG}) || (agent-browser screenshot ${LIVE_FRAME_PNG} >/dev/null && printf 'image/png\\n' && base64 -w0 ${LIVE_FRAME_PNG})`,
  `printf '\\n${FRAME_META_DELIM}\\n'`,
  `agent-browser get url 2>/dev/null || true`,
].join(" && ");

const DEVICE_VIEWPORTS: Record<
  "desktop" | "tablet" | "mobile",
  [number, number]
> = {
  desktop: [1280, 800],
  tablet: [768, 1024],
  mobile: [390, 844],
};

/**
 * Builds the sandbox shell command for one live-browser operation.
 * Navigation and interaction ops capture the updated frame in the same
 * sandbox exec call so the UI updates in a single round-trip.
 */
export function buildAgentBrowserCommand(op: AgentBrowserOp): string | null {
  switch (op.op) {
    case "frame":
      return CAPTURE_FRAME_CMD;
    case "open": {
      const url = normalizeAgentBrowserUrl(op.url);
      if (!url) return null;
      return `agent-browser open ${shellQuote(url)} >/dev/null && (timeout 6 agent-browser wait --load networkidle >/dev/null 2>&1 || sleep 0.8) && ${CAPTURE_FRAME_CMD}`;
    }
    case "click": {
      const x = Math.round(op.x);
      const y = Math.round(op.y);
      return `agent-browser mouse move ${x} ${y} && agent-browser mouse down && agent-browser mouse up && ${CAPTURE_FRAME_CMD}`;
    }
    case "dblclick": {
      const x = Math.round(op.x);
      const y = Math.round(op.y);
      return `agent-browser mouse move ${x} ${y} && agent-browser mouse down && agent-browser mouse up && agent-browser mouse down && agent-browser mouse up && ${CAPTURE_FRAME_CMD}`;
    }
    case "scroll":
      return `agent-browser mouse move ${Math.round(op.x)} ${Math.round(op.y)} && agent-browser mouse wheel ${Math.round(op.dy)} && ${CAPTURE_FRAME_CMD}`;
    case "type":
      return `agent-browser keyboard type ${shellQuote(op.text)} && ${CAPTURE_FRAME_CMD}`;
    case "press":
      return `agent-browser press ${shellQuote(op.key)} && ${CAPTURE_FRAME_CMD}`;
    case "nav":
      return op.dir === "reload"
        ? `agent-browser reload >/dev/null && (timeout 6 agent-browser wait --load networkidle >/dev/null 2>&1 || sleep 0.8) && ${CAPTURE_FRAME_CMD}`
        : `agent-browser ${op.dir} >/dev/null && ${CAPTURE_FRAME_CMD}`;
    case "set_device": {
      const [w, h] = DEVICE_VIEWPORTS[op.preset];
      return `agent-browser set viewport ${w} ${h} >/dev/null && ${CAPTURE_FRAME_CMD}`;
    }
    case "console":
      return `printf '=== Errors ===\\n' && (agent-browser errors 2>/dev/null || true) && printf '\\n=== Console ===\\n' && (agent-browser console 2>/dev/null || true)`;
  }
}

/** Splits frame stdout into mimeType, base64 image, and current URL. */
export function parseFrameOutput(stdout: string): {
  image: string;
  mimeType: "image/jpeg" | "image/png";
  url: string | null;
} | null {
  const delimIdx = stdout.indexOf(FRAME_META_DELIM);
  const head = (delimIdx === -1 ? stdout : stdout.slice(0, delimIdx))
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  let mimeType: "image/jpeg" | "image/png" = "image/jpeg";
  let image: string | undefined;

  if (head[0] === "image/jpeg" || head[0] === "image/png") {
    mimeType = head[0];
    image = head[1];
  } else {
    image = head[0];
  }

  if (!image || !/^[A-Za-z0-9+/=]+$/.test(image) || image.length < 100) {
    return null;
  }

  let url: string | null = null;
  if (delimIdx !== -1) {
    url =
      stdout
        .slice(delimIdx + FRAME_META_DELIM.length)
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean) ?? null;
  } else {
    url = head[1] ?? null;
  }

  return { image, mimeType, url };
}
