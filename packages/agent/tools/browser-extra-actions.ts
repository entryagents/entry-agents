import { shellEscape } from "./browser-shell";

/** Extra `agent-browser` actions beyond the core set in browser.ts. */
export const EXTRA_BROWSER_ACTIONS = [
  "dblclick",
  "check",
  "uncheck",
  "focus",
  "drag",
  "upload",
  "find",
  "read",
  "snapshot_delta",
  "snapshot_full",
  "screenshot_annotated",
  "pdf",
  "set_device",
  "set_color_scheme",
  "dialog",
  "cookies",
  "storage",
  "get_title",
  "get_html",
  "get_styles",
  "get_box",
  "is_visible",
  "highlight",
] as const;

export type ExtraBrowserAction = (typeof EXTRA_BROWSER_ACTIONS)[number];

export type ExtraBrowserInput = {
  action: string;
  url?: string;
  target?: string;
  value?: string;
  outputPath?: string;
  findBy?:
    | "role"
    | "text"
    | "label"
    | "placeholder"
    | "alt"
    | "title"
    | "testid";
  findAction?: "click" | "fill" | "hover" | "text" | "check";
  findName?: string;
  dialogAction?: "accept" | "dismiss" | "status";
  storageArea?: "local" | "session";
};

type Built = { ok: true; cmd: string } | { ok: false; error: string };

const need = (what: string, action: string): Built => ({
  ok: false,
  error: `${what} is required for action '${action}'`,
});

export function isExtraBrowserAction(
  action: string,
): action is ExtraBrowserAction {
  return (EXTRA_BROWSER_ACTIONS as readonly string[]).includes(action);
}

/** Builds the sandbox command for an extra action, or an input error. */
export function buildExtraBrowserCommand(input: ExtraBrowserInput): Built {
  const q = shellEscape;
  const { target, value } = input;
  switch (input.action as ExtraBrowserAction) {
    case "dblclick":
    case "check":
    case "uncheck":
    case "focus":
    case "get_html":
    case "get_styles":
    case "get_box":
    case "is_visible":
    case "highlight": {
      if (!target) return need("target", input.action);
      const map: Record<string, string> = {
        dblclick: "dblclick",
        check: "check",
        uncheck: "uncheck",
        focus: "focus",
        get_html: "get html",
        get_styles: "get styles",
        get_box: "get box",
        is_visible: "is visible",
        highlight: "highlight",
      };
      return {
        ok: true,
        cmd: `agent-browser ${map[input.action]} ${q(target)}`,
      };
    }
    case "drag":
      if (!target || !value)
        return need("target (source) and value (destination)", "drag");
      return { ok: true, cmd: `agent-browser drag ${q(target)} ${q(value)}` };
    case "upload":
      if (!target || !value)
        return need("target and value (file path)", "upload");
      return { ok: true, cmd: `agent-browser upload ${q(target)} ${q(value)}` };
    case "find": {
      if (!input.findBy || !value) return need("findBy and value", "find");
      const action = input.findAction ?? "click";
      const name =
        input.findBy === "role" && input.findName
          ? ` --name ${q(input.findName)}`
          : "";
      const fill = action === "fill" ? ` ${q(target ?? "")}` : "";
      return {
        ok: true,
        cmd: `agent-browser find ${input.findBy} ${q(value)} ${action}${fill}${name}`,
      };
    }
    case "read":
      return {
        ok: true,
        cmd: `agent-browser read${input.url ? ` ${q(input.url)}` : ""}`,
      };
    case "snapshot_delta":
      return { ok: true, cmd: "agent-browser snapshot -i --delta" };
    case "snapshot_full":
      return { ok: true, cmd: "agent-browser snapshot" };
    case "screenshot_annotated":
      return {
        ok: true,
        cmd: `agent-browser screenshot --annotate ${q(input.outputPath?.trim() || ".entry-screenshots/annotated.png")}`,
      };
    case "pdf":
      return {
        ok: true,
        cmd: `agent-browser pdf ${q(input.outputPath?.trim() || ".entry-screenshots/page.pdf")}`,
      };
    case "set_device":
      if (!value)
        return need("value (device name, e.g. iPhone 14)", "set_device");
      return { ok: true, cmd: `agent-browser set device ${q(value)}` };
    case "set_color_scheme":
      if (value !== "dark" && value !== "light")
        return need("value ('dark' or 'light')", "set_color_scheme");
      return { ok: true, cmd: `agent-browser set media ${value}` };
    case "dialog":
      return {
        ok: true,
        cmd: `agent-browser dialog ${input.dialogAction ?? "status"}${
          input.dialogAction === "accept" && value ? ` ${q(value)}` : ""
        }`,
      };
    case "cookies":
      return { ok: true, cmd: "agent-browser cookies" };
    case "storage":
      return {
        ok: true,
        cmd: `agent-browser storage ${input.storageArea ?? "local"}${value ? ` ${q(value)}` : ""}`,
      };
    case "get_title":
      return { ok: true, cmd: "agent-browser get title" };
  }
}
