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
  z.object({ op: z.literal("tabs_list") }),
  z.object({
    op: z.literal("tabs_open"),
    url: z.string().max(2048).optional(),
  }),
  z.object({
    op: z.literal("tabs_focus"),
    index: z.number().int().min(0).max(50),
  }),
  z.object({
    op: z.literal("tabs_close"),
    index: z.number().int().min(0).max(50).optional(),
  }),
  z.object({
    op: z.literal("snapshot"),
    mode: z.enum(["interactive", "delta", "full"]).optional(),
  }),
  z.object({
    op: z.literal("click_ref"),
    ref: z.string().regex(/^@?[A-Za-z0-9_-]{1,32}$/),
  }),
  z.object({
    op: z.literal("fill_ref"),
    ref: z.string().regex(/^@?[A-Za-z0-9_-]{1,32}$/),
    text: z.string().max(2000),
  }),
  z.object({ op: z.literal("console") }),
  z.object({ op: z.literal("errors") }),
  z.object({ op: z.literal("network") }),
  z.object({ op: z.literal("cookies") }),
  z.object({
    op: z.literal("storage"),
    area: z.enum(["local", "session"]).optional(),
  }),
  z.object({
    op: z.literal("set_device"),
    preset: z.enum(["desktop", "tablet", "phone"]),
  }),
  z.object({
    op: z.literal("set_color_scheme"),
    scheme: z.enum(["dark", "light"]),
  }),
  z.object({ op: z.literal("screenshot_annotated") }),
  z.object({ op: z.literal("pdf") }),
  z.object({ op: z.literal("eval"), expression: z.string().min(1).max(2000) }),
]);

export type AgentBrowserOp = z.infer<typeof agentBrowserOpSchema>;

export interface AgentBrowserTabInfo {
  index: number;
  active: boolean;
  title: string;
  url: string;
}

export const LIVE_FRAME_PATH = "/tmp/entry-live-frame.jpg";
export const ANNOTATED_FRAME_PATH = "/tmp/entry-annotated-frame.png";
export const EXPORT_PDF_PATH = ".entry-screenshots/page.pdf";

const FRAME_DELIM = "___ENTRY_FRAME_META___";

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

const DEVICE_VIEWPORTS: Record<
  "desktop" | "tablet" | "phone",
  [number, number]
> = {
  desktop: [1280, 800],
  tablet: [768, 1024],
  phone: [390, 844],
};

/** Builds the sandbox shell command for one live-browser operation. */
export function buildAgentBrowserCommand(op: AgentBrowserOp): string | null {
  switch (op.op) {
    case "frame":
      return [
        `agent-browser screenshot --screenshot-format jpeg --screenshot-quality 62 ${LIVE_FRAME_PATH} >/dev/null 2>&1`,
        `base64 -w0 ${LIVE_FRAME_PATH}`,
        `printf '\\n${FRAME_DELIM}\\n'`,
        `agent-browser get url 2>/dev/null || true`,
        `agent-browser get title 2>/dev/null || true`,
      ].join(" && ");
    case "open": {
      const url = normalizeAgentBrowserUrl(op.url);
      return url ? `agent-browser open ${shellQuote(url)}` : null;
    }
    case "click": {
      const x = Math.round(op.x);
      const y = Math.round(op.y);
      return `agent-browser mouse move ${x} ${y} && agent-browser mouse down && agent-browser mouse up`;
    }
    case "dblclick": {
      const x = Math.round(op.x);
      const y = Math.round(op.y);
      return `agent-browser mouse move ${x} ${y} && agent-browser mouse down && agent-browser mouse up && agent-browser mouse down && agent-browser mouse up`;
    }
    case "scroll":
      return `agent-browser mouse move ${Math.round(op.x)} ${Math.round(op.y)} && agent-browser mouse wheel ${Math.round(op.dy)}`;
    case "type":
      return `agent-browser keyboard type ${shellQuote(op.text)}`;
    case "press":
      return `agent-browser press ${shellQuote(op.key)}`;
    case "nav":
      return `agent-browser ${op.dir}`;
    case "tabs_list":
      return "agent-browser tab list";
    case "tabs_open": {
      if (!op.url?.trim()) return "agent-browser tab new";
      const url = normalizeAgentBrowserUrl(op.url);
      return url ? `agent-browser tab new ${shellQuote(url)}` : null;
    }
    case "tabs_focus":
      return `agent-browser tab ${op.index}`;
    case "tabs_close":
      return op.index !== undefined
        ? `agent-browser tab close ${op.index}`
        : "agent-browser tab close";
    case "snapshot":
      if (op.mode === "delta") return "agent-browser snapshot -i --delta";
      if (op.mode === "full") return "agent-browser snapshot";
      return "agent-browser snapshot -i";
    case "click_ref": {
      const ref = op.ref.startsWith("@") ? op.ref : `@${op.ref}`;
      return `agent-browser click ${shellQuote(ref)}`;
    }
    case "fill_ref": {
      const ref = op.ref.startsWith("@") ? op.ref : `@${op.ref}`;
      return `agent-browser fill ${shellQuote(ref)} ${shellQuote(op.text)}`;
    }
    case "console":
      return "agent-browser console";
    case "errors":
      return "agent-browser errors";
    case "network":
      return "agent-browser network requests";
    case "cookies":
      return "agent-browser cookies";
    case "storage":
      return `agent-browser storage ${op.area ?? "local"}`;
    case "set_device": {
      const [w, h] = DEVICE_VIEWPORTS[op.preset];
      return `agent-browser set viewport ${w} ${h}`;
    }
    case "set_color_scheme":
      return `agent-browser set media ${op.scheme}`;
    case "screenshot_annotated":
      return `agent-browser screenshot --annotate ${ANNOTATED_FRAME_PATH} >/dev/null 2>&1 && base64 -w0 ${ANNOTATED_FRAME_PATH}`;
    case "pdf":
      return `mkdir -p .entry-screenshots && agent-browser pdf ${shellQuote(EXPORT_PDF_PATH)} && echo ${shellQuote(EXPORT_PDF_PATH)}`;
    case "eval":
      return `agent-browser eval ${shellQuote(op.expression)}`;
  }
}

/** Splits `frame` stdout into the base64 JPEG, current URL, and optional title. */
export function parseFrameOutput(
  stdout: string,
): { image: string; url: string | null; title?: string | null } | null {
  const delimIdx = stdout.indexOf(FRAME_DELIM);
  if (delimIdx !== -1) {
    const image = stdout.slice(0, delimIdx).trim();
    if (!image || !/^[A-Za-z0-9+/=]+$/.test(image) || image.length < 100) {
      return null;
    }
    const metaLines = stdout
      .slice(delimIdx + FRAME_DELIM.length)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      image,
      url: metaLines[0] ?? null,
      title: metaLines[1] ?? null,
    };
  }

  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const image = lines[0];
  if (!image || !/^[A-Za-z0-9+/=]+$/.test(image) || image.length < 100) {
    return null;
  }
  return { image, url: lines[1] ?? null };
}

/** Parses `agent-browser tab list` stdout into structured tab entries. */
export function parseTabsOutput(stdout: string): AgentBrowserTabInfo[] {
  const tabs: AgentBrowserTabInfo[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    // Common agent-browser format: "[0] * Title - https://example.com" or "0: https://..."
    const match = line.match(
      /^\[?(\d+)\]?:?\s*(\*)?\s*(.+?)(?:\s+[-—]\s+(https?:\/\/\S+))?$/,
    );
    if (!match) continue;
    const index = Number.parseInt(match[1] ?? "0", 10);
    const active = Boolean(match[2]);
    const partA = (match[3] ?? "").trim();
    const partB = (match[4] ?? "").trim();
    if (partB) {
      tabs.push({ index, active, title: partA || partB, url: partB });
    } else if (/^https?:\/\//i.test(partA)) {
      tabs.push({ index, active, title: partA, url: partA });
    } else {
      tabs.push({ index, active, title: partA, url: "" });
    }
  }
  return tabs;
}
