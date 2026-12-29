import { useEffect, useState } from "react";
import type { WebAgentUIMessage } from "@/app/types";
import type { FileSuggestion } from "@/app/api/sessions/[sessionId]/files/route";
import type { DevServerControls } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-dev-server";
import {
  WorkspacePanel,
  type WorkspacePanelProps,
} from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-panel";
import type { WorkspaceReviewTabProps } from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-review-tab";

const longFile =
  "src/really-long-nested-folder/another-long-folder/deeply-nested-folder/very-long-file-name-that-needs-truncation.md";
const files: FileSuggestion[] = [
  "README.md",
  "src/index.ts",
  longFile,
  "package.json",
].map((value) => ({ value, display: value, isDirectory: false }));
const todosMessages: WebAgentUIMessage[] = [
  {
    id: "fixture-todo",
    role: "assistant",
    parts: [
      {
        type: "tool-todo_write",
        toolCallId: "fixture-todos",
        state: "output-available",
        input: {
          todos: [
            {
              id: "1",
              content: "Verify file path and workspace state",
              status: "completed",
            },
            {
              id: "2",
              content: "Inspect " + "x".repeat(180),
              status: "in_progress",
            },
            {
              id: "3",
              content: "Confirm recorded findings",
              status: "pending",
            },
          ],
        },
        output: { success: true },
      } as WebAgentUIMessage["parts"][number],
    ],
  },
];
const syntheticLocalUrl = "https://fixture-workspace.invalid:3000/";
function frameImage() {
  const c = document.createElement("canvas");
  c.width = 400;
  c.height = 300;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Missing fixture canvas");
  ctx.fillStyle = "#f4f4f5";
  ctx.fillRect(0, 0, 400, 300);
  ctx.fillStyle = "#25252a";
  ctx.font = "16px sans-serif";
  ctx.fillText("Fabricated local preview", 30, 40);
  ctx.strokeStyle = "#555";
  ctx.strokeRect(30, 80, 200, 36);
  return c.toDataURL("image/png").split(",")[1];
}
export function installWorkspaceRemainingFixture(
  state: string,
  width: string,
  props: WorkspaceReviewTabProps,
  record: (kind: string, value?: unknown) => void,
) {
  // Browser pages share a disposable profile. Do not accidentally import a
  // previous scenario's terminal writes; seed only the intended offline history.
  localStorage.removeItem("entry:terminal-logs:fixture-session");
  localStorage.removeItem("entry:terminal-history:fixture-session");
  if (state === "offline")
    localStorage.setItem(
      "entry:terminal-logs:fixture-session",
      JSON.stringify([
        {
          id: "offline-history",
          command: "echo retained",
          cwd: "/fixture",
          timestamp: "2026-01-01T00:00:00Z",
          result: {
            success: true,
            stdout: "Retained previous terminal output",
            stderr: "",
            exitCode: 0,
            cwd: "/fixture",
            truncated: false,
          },
        },
      ]),
    );
  let browserOffline = false;
  Object.assign(window, {
    fixtureBrowserFail: () => {
      browserOffline = true;
    },
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => record("clipboard", text) },
  });
  const image = frameImage();
  window.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        location.origin,
      );
      if (url.origin !== location.origin)
        throw new Error("Fixture blocks external origin");
      const method = init?.method ?? "GET";
      const path = url.pathname;
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;
      record("workspace-request", { method, path, body });
      if (path === "/api/settings/preferences")
        return Response.json({ compactionThreshold: 95 });
      if (path.endsWith("/files/content") && method === "GET") {
        const file = url.searchParams.get("path");
        if (state === "offline")
          return Response.json(
            { error: "Workspace file unavailable" },
            { status: 503 },
          );
        if (file === "package.json")
          return Response.json({
            path: file,
            kind: "text",
            content: '{"scripts":{"test":"fixture-test"}}',
            size: 35,
          });
        const content = file?.endsWith(".md")
          ? "# Fixture document\n\nA locally fabricated file preview.\n\n" +
            "p".repeat(200)
          : "export const fixture = true;\n";
        return Response.json({
          path: file,
          kind: "text",
          content,
          size: content.length,
        });
      }
      if (path.endsWith("/terminal") && method === "POST")
        return Response.json({
          success: true,
          stdout: "Local mock output " + "y".repeat(180),
          stderr: "",
          exitCode: 0,
          cwd: "/fixture",
          truncated: false,
        });
      if (path.endsWith("/agent-browser") && method === "POST") {
        if (browserOffline)
          return Response.json(
            { ok: false, error: "Fixture browser disconnected" },
            { status: 503 },
          );
        return Response.json({
          ok: true,
          image,
          mimeType: "image/png",
          url: syntheticLocalUrl,
        });
      }
      if (path.endsWith("/diff/version")) return Response.json({ files: [] });
      // All other paths are fail-closed and never make a real request.
      throw new Error("Unexpected fixture request: " + method + " " + path);
    },
    { preconnect: () => {} },
  );
  const local = state.startsWith("compact-local-");
  const canRun = state !== "offline" && state !== "compact-local-unstarted";
  const devServer: DevServerControls = {
    state: canRun
      ? {
          status: "ready",
          info: { url: syntheticLocalUrl, port: 3000, packagePath: "." },
        }
      : { status: "idle" },
    menuLabel: "Fixture dev server",
    menuDetail: null,
    showStopAction: false,
    handlePrimaryAction: async () => record("unexpected-dev-start"),
    handleStopAction: async () => record("unexpected-dev-stop"),
  };
  return function RemainingFixture() {
    const [mode, setMode] = useState(state);
    useEffect(() => {
      if (local) Object.assign(window, { fixtureCompactLocalState: setMode });
    }, []);

    const panelProps: WorkspacePanelProps = {
      ...props,
      session: {
        ...props.session,
        repoName: local
          ? null
          : mode === "terminal-ime"
            ? "a-repository-with-an-extremely-long-name-that-needs-a-compact-prompt"
            : "fixture-repo",
        repoOwner: local ? null : "fixture-owner",
        ...(local ? { cloneUrl: null, branch: null } : {}),
      },
      messages: mode === "tasks-empty" || local ? [] : todosMessages,
      hasRepo: local ? false : props.hasRepo,
      onCreateRepoClick: local
        ? () => record("connect-repo")
        : props.onCreateRepoClick,
      refreshDiff: local
        ? async () => {
            record("refresh-diff");
          }
        : props.refreshDiff,
      contextMessages: [],
      hasSandbox: canRun,
      diffIsStale:
        mode === "offline" ||
        mode === "diff-stale" ||
        mode === "diff-stale-empty" ||
        mode === "compact-local-stale",
      diffCachedAt:
        mode === "offline" || mode === "diff-stale"
          ? new Date("2026-01-01T00:00:00Z")
          : null,
      diffError:
        mode === "diff-error" || mode === "compact-local-error"
          ? "Fixture refresh unavailable"
          : null,
      diffLoading: mode === "diff-loading" || mode === "compact-local-loading",
      diffFiles:
        mode === "diff-clean" ||
        mode === "diff-stale-empty" ||
        (local &&
          ![
            "compact-local-loading",
            "compact-local-error",
            "compact-local-changed",
          ].includes(mode))
          ? []
          : mode === "diff-error" ||
              mode === "diff-loading" ||
              mode === "compact-local-error" ||
              mode === "compact-local-loading"
            ? null
            : props.diffFiles,
      hasDiff: mode !== "diff-error" && mode !== "diff-loading",

      files: mode === "loading" || mode === "offline" ? [] : files,
      filesLoading: mode === "loading",
      devServer,
      onMentionInChat: (mention) => record("mention", mention),
      refreshFiles: () => record("refresh-files"),
    };
    return (
      <main
        className="min-h-0 flex flex-col overflow-hidden"
        style={{ width, maxWidth: "100%", height: "100dvh", margin: "0 auto" }}
      >
        <WorkspacePanel {...panelProps} />
      </main>
    );
  };
}
