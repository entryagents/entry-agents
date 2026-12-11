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
]);

export type AgentBrowserOp = z.infer<typeof agentBrowserOpSchema>;

export const LIVE_FRAME_PATH = "/tmp/entry-live-frame.jpg";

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

/** Builds the sandbox shell command for one live-browser operation. */
export function buildAgentBrowserCommand(op: AgentBrowserOp): string | null {
  switch (op.op) {
    case "frame":
      return `agent-browser screenshot --screenshot-format jpeg --screenshot-quality 60 ${LIVE_FRAME_PATH} >/dev/null 2>&1 && base64 -w0 ${LIVE_FRAME_PATH} && echo && agent-browser get url`;
    case "open": {
      const url = normalizeAgentBrowserUrl(op.url);
      return url ? `agent-browser open ${shellQuote(url)}` : null;
    }
    case "click": {
      const x = Math.round(op.x);
      const y = Math.round(op.y);
      return `agent-browser mouse move ${x} ${y} && agent-browser mouse down && agent-browser mouse up`;
    }
    case "scroll":
      return `agent-browser mouse move ${Math.round(op.x)} ${Math.round(op.y)} && agent-browser mouse wheel ${Math.round(op.dy)}`;
    case "type":
      return `agent-browser keyboard type ${shellQuote(op.text)}`;
    case "press":
      return `agent-browser press ${shellQuote(op.key)}`;
    case "nav":
      return `agent-browser ${op.dir}`;
  }
}

/** Splits `frame` stdout into the base64 JPEG and current URL. */
export function parseFrameOutput(
  stdout: string,
): { image: string; url: string | null } | null {
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const image = lines[0];
  if (!image || !/^[A-Za-z0-9+/=]+$/.test(image) || image.length < 100)
    return null;
  return { image, url: lines[1] ?? null };
}
