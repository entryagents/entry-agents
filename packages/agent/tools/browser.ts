import { tool } from "ai";
import { z } from "zod";
import {
  buildExtraBrowserCommand,
  EXTRA_BROWSER_ACTIONS,
  isExtraBrowserAction,
} from "./browser-extra-actions";
import { shellEscape } from "./browser-shell";
import { resolveWorkspacePath } from "./path-security";
import { getSandboxForCommand } from "./utils";

const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
]);

function isBlockedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "file:"
    ) {
      return true;
    }
    return BLOCKED_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolves a workspace-relative file path (e.g. `index.html`, `dist/index.html`)
 * or omitted URL into a live local HTTP URL by detecting a running dev server
 * or starting a lightweight background static server in the sandbox.
 */
function buildAutoOpenCommand(
  rawUrl: string | undefined,
  workingDirectory: string,
  viewport?: { width: number; height: number },
): { ok: true; cmd: string } | { ok: false; error: string } {
  const viewportPrefix = viewport
    ? `agent-browser set viewport ${viewport.width} ${viewport.height} && `
    : "";

  // Explicit HTTP(S) URL
  if (rawUrl && /^https?:\/\//i.test(rawUrl.trim())) {
    const url = rawUrl.trim();
    if (isBlockedUrl(url)) {
      return { ok: false, error: `Blocked URL host or scheme: ${url}` };
    }
    return {
      ok: true,
      cmd: `${viewportPrefix}agent-browser open ${shellEscape(url)}`,
    };
  }

  // Workspace-relative HTML file path (e.g. "index.html", "public/app.html")
  if (rawUrl && rawUrl.trim().length > 0) {
    const trimmed = rawUrl.trim().replace(/^file:\/\//i, "");
    const abs = resolveWorkspacePath(trimmed, workingDirectory);
    if (!abs) {
      return {
        ok: false,
        error: `Invalid path outside workspace: ${rawUrl}`,
      };
    }
    const dir = abs.slice(0, abs.lastIndexOf("/")) || workingDirectory;
    const file = abs.slice(abs.lastIndexOf("/") + 1);
    const port = 4179;
    const serveCmd = [
      `if ! ss -tln 2>/dev/null | grep -q ":${port} "; then`,
      `  nohup python3 -m http.server ${port} --bind 127.0.0.1 --directory ${shellEscape(dir)} >/tmp/entry-browser-static.log 2>&1 &`,
      `  sleep 0.5;`,
      `fi`,
      `${viewportPrefix}agent-browser open ${shellEscape(`http://127.0.0.1:${port}/${file}`)}`,
    ].join(" ");
    return { ok: true, cmd: serveCmd };
  }

  // Omitted URL: auto-detect running dev server port, or serve workspace index.html
  const autoDetectCmd = [
    `TARGET_URL="";`,
    `for p in 3000 5173 4173 8080 8000 4321; do`,
    `  if curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$p"; then TARGET_URL="http://127.0.0.1:$p"; break; fi;`,
    `done;`,
    `if [ -z "$TARGET_URL" ]; then`,
    `  STATIC_DIR="";`,
    `  for d in . public dist build out; do`,
    `    if [ -f "$d/index.html" ]; then STATIC_DIR="$d"; break; fi;`,
    `  done;`,
    `  if [ -n "$STATIC_DIR" ]; then`,
    `    nohup python3 -m http.server 4179 --bind 127.0.0.1 --directory "$STATIC_DIR" >/tmp/entry-browser-static.log 2>&1 &`,
    `    sleep 0.5;`,
    `    TARGET_URL="http://127.0.0.1:4179";`,
    `  else`,
    `    echo "No running dev server or index.html found in workspace" >&2; exit 1;`,
    `  fi;`,
    `fi;`,
    `${viewportPrefix}agent-browser open "$TARGET_URL"`,
  ].join(" ");

  return { ok: true, cmd: autoDetectCmd };
}

/**
 * First-class browser automation tool running inside the sandbox.
 * Supports auto-detecting local dev servers / static HTML files, multi-tab
 * navigation, structured waits, DOM snapshots, interactions, screenshots,
 * console/error/network inspection, and JS evaluation.
 */
export function browserTool() {
  return tool({
    description: `Drive the sandbox's built-in headless browser directly. ALWAYS use this tool for web/UI testing, screenshots, clicking, filling forms, and checking console/network errors — never install Playwright or Chromium via npm.
Actions:
- open: Navigate to a URL or workspace HTML file (e.g. "index.html"). If url is omitted, auto-detects a running local dev server or serves the workspace's index.html automatically.
- snapshot: Get interactive elements with @ref IDs for clicking/filling.
- click / hover / fill / type / select / press / scroll: Interact with elements by @ref or CSS selector.
- wait: Wait for a selector, text, URL pattern, or load state (optional timeoutMs).
- back / forward / reload: Browser history navigation.
- get_url / get_text: Read the current page URL or text content of an element (or full page).
- tabs_list / tabs_open / tabs_focus / tabs_close: Manage multiple browser tabs.
- screenshot: Save a PNG screenshot to the workspace (then inspect it with read).
- console / errors / network: Read browser console output, page errors, or network requests.
- eval: Evaluate a JavaScript expression in the active page.
- close: Close the browser session.
Advanced actions:
- find: Semantic locator without refs. findBy (role|text|label|placeholder|alt|title|testid) + value (the text or role), findAction (click|fill|hover|text|check), findName (accessible name for role), target (text to type when findAction is fill). Prefer this over CSS selectors.
- dblclick / check / uncheck / focus / highlight / drag (target to value) / upload (target input, value file path).
- snapshot_delta: Only what changed since the last snapshot (cheaper after each action). snapshot_full: full accessibility tree.
- screenshot_annotated: Screenshot with numbered element labels. pdf: Save the page as PDF.
- read: Fetch agent-readable markdown/text for a URL (or the current page) without full rendering.
- set_device (value e.g. "iPhone 14") and set_color_scheme (value dark|light) for responsive and theme testing.
- dialog: dialogAction accept|dismiss|status for alert/confirm/prompt dialogs.
- cookies / storage (storageArea local|session) / get_title / get_html / get_styles / get_box / is_visible for inspecting state.
Authenticated flows: When the user explicitly asks you to sign into a site on their behalf and provides credentials (or saved secret env vars), use fill/click to sign in cleanly inside this isolated sandbox. Never echo raw passwords or tokens back in your chat messages.`,
    inputSchema: z.object({
      action: z.enum([
        "open",
        "snapshot",
        "click",
        "hover",
        "fill",
        "type",
        "select",
        "press",
        "scroll",
        "wait",
        "back",
        "forward",
        "reload",
        "get_url",
        "get_text",
        "tabs_list",
        "tabs_open",
        "tabs_focus",
        "tabs_close",
        "screenshot",
        "console",
        "errors",
        "network",
        "eval",
        "close",
        ...EXTRA_BROWSER_ACTIONS,
      ]),
      findBy: z
        .enum([
          "role",
          "text",
          "label",
          "placeholder",
          "alt",
          "title",
          "testid",
        ])
        .optional(),
      findAction: z
        .enum(["click", "fill", "hover", "text", "check"])
        .optional(),
      findName: z.string().optional(),
      dialogAction: z.enum(["accept", "dismiss", "status"]).optional(),
      storageArea: z.enum(["local", "session"]).optional(),
      url: z
        .string()
        .optional()
        .describe(
          "URL or workspace-relative HTML file path (for open / tabs_open / wait)",
        ),
      target: z
        .string()
        .optional()
        .describe(
          "Element @ref, CSS selector, tab index/ID, or scroll direction (up/down)",
        ),
      value: z
        .string()
        .optional()
        .describe(
          "Text value, key name, option value, wait text, or JS expression",
        ),
      timeoutMs: z
        .number()
        .int()
        .min(100)
        .max(60000)
        .optional()
        .describe("Timeout in ms (for action: 'wait', default: 10000)"),
      outputPath: z
        .string()
        .optional()
        .describe(
          "Workspace-relative PNG path for screenshot (default: .entry-screenshots/page.png)",
        ),
      fullPage: z
        .boolean()
        .optional()
        .default(false)
        .describe("Capture full scrollable page (for action: 'screenshot')"),
      viewportWidth: z.number().int().min(320).max(2560).optional(),
      viewportHeight: z.number().int().min(320).max(2560).optional(),
    }),
    execute: async (input, { experimental_context, abortSignal }) => {
      const { sandbox } = await getSandboxForCommand(experimental_context);
      const workingDirectory = sandbox.workingDirectory;

      const buildCommand = ():
        | { ok: true; cmd: string; screenshotPath?: string }
        | { ok: false; error: string } => {
        switch (input.action) {
          case "open": {
            const viewport =
              input.viewportWidth && input.viewportHeight
                ? { width: input.viewportWidth, height: input.viewportHeight }
                : undefined;
            return buildAutoOpenCommand(input.url, workingDirectory, viewport);
          }
          case "snapshot":
            return { ok: true, cmd: "agent-browser snapshot -i" };
          case "click":
            if (!input.target)
              return {
                ok: false,
                error: "target is required for action 'click'",
              };
            return {
              ok: true,
              cmd: `agent-browser click ${shellEscape(input.target)}`,
            };
          case "hover":
            if (!input.target)
              return {
                ok: false,
                error: "target is required for action 'hover'",
              };
            return {
              ok: true,
              cmd: `agent-browser hover ${shellEscape(input.target)}`,
            };
          case "fill":
            if (!input.target || input.value === undefined) {
              return {
                ok: false,
                error: "target and value are required for action 'fill'",
              };
            }
            return {
              ok: true,
              cmd: `agent-browser fill ${shellEscape(input.target)} ${shellEscape(input.value)}`,
            };
          case "type":
            if (!input.target || input.value === undefined) {
              return {
                ok: false,
                error: "target and value are required for action 'type'",
              };
            }
            return {
              ok: true,
              cmd: `agent-browser type ${shellEscape(input.target)} ${shellEscape(input.value)}`,
            };
          case "select":
            if (!input.target || input.value === undefined) {
              return {
                ok: false,
                error: "target and value are required for action 'select'",
              };
            }
            return {
              ok: true,
              cmd: `agent-browser select ${shellEscape(input.target)} ${shellEscape(input.value)}`,
            };
          case "press":
            if (!input.value)
              return {
                ok: false,
                error: "value (key name) is required for action 'press'",
              };
            return {
              ok: true,
              cmd: `agent-browser press ${shellEscape(input.value)}`,
            };
          case "scroll": {
            const dir = input.target?.trim() || "down";
            const amount = input.value?.trim() || "500";
            return {
              ok: true,
              cmd: `agent-browser scroll ${shellEscape(dir)} ${shellEscape(amount)}`,
            };
          }
          case "wait": {
            if (input.target) {
              return {
                ok: true,
                cmd: `agent-browser wait ${shellEscape(input.target)}`,
              };
            }
            if (input.value) {
              return {
                ok: true,
                cmd: `agent-browser wait --text ${shellEscape(input.value)}`,
              };
            }
            if (input.url) {
              return {
                ok: true,
                cmd: `agent-browser wait --url ${shellEscape(input.url)}`,
              };
            }
            return {
              ok: true,
              cmd: `agent-browser wait ${input.timeoutMs ?? 1500}`,
            };
          }
          case "back":
            return { ok: true, cmd: "agent-browser back" };
          case "forward":
            return { ok: true, cmd: "agent-browser forward" };
          case "reload":
            return { ok: true, cmd: "agent-browser reload" };
          case "get_url":
            return { ok: true, cmd: "agent-browser get url" };
          case "get_text":
            return {
              ok: true,
              cmd: input.target
                ? `agent-browser get text ${shellEscape(input.target)}`
                : "agent-browser get text body",
            };
          case "tabs_list":
            return { ok: true, cmd: "agent-browser tab" };
          case "tabs_open":
            if (input.url && isBlockedUrl(input.url)) {
              return {
                ok: false,
                error: `Blocked URL host or scheme: ${input.url}`,
              };
            }
            return {
              ok: true,
              cmd: input.url
                ? `agent-browser tab new ${shellEscape(input.url)}`
                : "agent-browser tab new",
            };
          case "tabs_focus":
            if (!input.target) {
              return {
                ok: false,
                error: "target (tab index) is required for action 'tabs_focus'",
              };
            }
            return {
              ok: true,
              cmd: `agent-browser tab ${shellEscape(input.target)}`,
            };
          case "tabs_close":
            return {
              ok: true,
              cmd: input.target
                ? `agent-browser tab close ${shellEscape(input.target)}`
                : "agent-browser tab close",
            };
          case "screenshot": {
            const rel =
              input.outputPath?.trim() || ".entry-screenshots/page.png";
            const abs = resolveWorkspacePath(rel, workingDirectory);
            if (!abs)
              return {
                ok: false,
                error: `Invalid outputPath outside workspace: ${rel}`,
              };
            const dir = abs.slice(0, abs.lastIndexOf("/")) || workingDirectory;
            const flag = input.fullPage ? " --full" : "";
            return {
              ok: true,
              cmd: `mkdir -p ${shellEscape(dir)} && agent-browser screenshot${flag} ${shellEscape(abs)}`,
              screenshotPath: rel,
            };
          }
          case "console":
            return { ok: true, cmd: "agent-browser console" };
          case "errors":
            return { ok: true, cmd: "agent-browser errors" };
          case "network":
            return { ok: true, cmd: "agent-browser network requests" };
          case "eval":
            if (!input.value)
              return {
                ok: false,
                error: "value (JS expression) is required for action 'eval'",
              };
            return {
              ok: true,
              cmd: `agent-browser eval ${shellEscape(input.value)}`,
            };
          case "close":
            return { ok: true, cmd: "agent-browser close" };
          default:
            return isExtraBrowserAction(input.action)
              ? buildExtraBrowserCommand(input)
              : { ok: false, error: `Unknown browser action: ${input.action}` };
        }
      };

      const built = buildCommand();
      if (!built.ok) {
        return { success: false, error: built.error };
      }

      const timeoutMs = Math.min(
        Math.max(input.timeoutMs ?? 60_000, 15_000),
        120_000,
      );
      const timeoutSec = Math.ceil(timeoutMs / 1000);
      const guardedCmd = `if command -v timeout >/dev/null 2>&1; then timeout -k 5s ${timeoutSec}s bash -lc ${shellEscape(built.cmd)}; else ${built.cmd}; fi`;

      let res: Awaited<ReturnType<typeof sandbox.exec>>;
      try {
        res = await sandbox.exec(
          guardedCmd,
          workingDirectory,
          timeoutMs + 5_000,
          {
            signal: abortSignal,
            env: {
              AGENT_BROWSER_ARGS:
                "--no-sandbox,--disable-dev-shm-usage,--hide-scrollbars",
            },
          },
        );
      } catch (err) {
        return {
          success: false,
          error:
            err instanceof Error
              ? `browser ${input.action} timed out or failed: ${err.message}`
              : `browser ${input.action} failed`,
        };
      }

      if (!res.success) {
        if (res.exitCode === 124 || res.exitCode === 137) {
          return {
            success: false,
            error: `browser ${input.action} timed out after ${timeoutSec}s. For raw files, APIs, or source code URLs, use web_fetch instead of browser.`,
          };
        }
        return {
          success: false,
          error: (
            res.stderr ||
            res.stdout ||
            `browser ${input.action} failed`
          ).trim(),
        };
      }

      return {
        success: true,
        action: input.action,
        ...(built.screenshotPath
          ? { screenshotPath: built.screenshotPath }
          : {}),
        output: (res.stdout || "").trim().slice(0, 12_000),
      };
    },
  });
}
