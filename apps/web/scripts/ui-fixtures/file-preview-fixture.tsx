import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { SWRConfig } from "swr";
import {
  GitPanelProvider,
  useGitPanel,
} from "../../app/sessions/[sessionId]/chats/[chatId]/git-panel-context";
import { FileTabView } from "../../app/sessions/[sessionId]/chats/[chatId]/file-tab-view";
import { WorkspaceFileTab } from "../../app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-file-tab";
import "../../app/sessions/[sessionId]/chats/[chatId]/workspace/rail.css";

const first = "docs/first.md";
const second =
  "docs/" + "very-long-repository-file-name-".repeat(5) + "second.md";
const q = new URLSearchParams(location.search);
const calls: Array<{ path: string; method: string }> = [];
const clipboard: string[] = [];
let resolvePending: (() => void) | null = null;
let pendingStarted = false;
let nextResult = "error";
let clipboardDenied = q.get("clipboard") === "deny";
Object.assign(window, {
  fixtureCalls: calls,
  fixtureClipboard: clipboard,
  fixtureResolve: (state: string) => {
    nextResult = state;
    resolvePending?.();
  },
  fixturePending: () => pendingStarted,
  fixtureClipboardDeny: (denied: boolean) => {
    clipboardDenied = denied;
  },
});
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: async (text: string) => {
      if (clipboardDenied) throw new Error("Clipboard denied");
      clipboard.push(text);
    },
  },
});
window.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    const path = url.searchParams.get("path") ?? "";
    calls.push({ path, method: init?.method ?? "GET" });
    if (url.pathname !== "/api/sessions/fixture-session/files/content")
      return Response.json({ error: "unmocked" }, { status: 404 });
    if (path === second && !pendingStarted) {
      pendingStarted = true;
      await new Promise<void>((resolve) => {
        resolvePending = resolve;
      });
    }
    if (path === second && nextResult === "error")
      return Response.json({ error: "" }, { status: 503 });
    return Response.json({
      path: path === second && nextResult === "mismatch" ? first : path,
      content: path === first ? "FIRST FILE CONTENT" : "SECOND FILE CONTENT",
      size: path === first ? 18 : 19,
      kind: "text",
    });
  },
  { preconnect: () => {} },
);
function PreviewFixture() {
  const { openAgentFileTab } = useGitPanel();
  const [railPath, setRailPath] = useState(first);
  const rail = q.get("surface") === "rail";
  return (
    <main className="flex h-dvh min-w-0 flex-col overflow-hidden">
      <div className="flex gap-2 p-2">
        <button
          type="button"
          onClick={() => (rail ? setRailPath(first) : openAgentFileTab(first))}
        >
          File A
        </button>
        <button
          type="button"
          onClick={() =>
            rail ? setRailPath(second) : openAgentFileTab(second)
          }
        >
          File B
        </button>
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden" data-file-preview>
        {rail ? (
          <WorkspaceFileTab
            sessionId="fixture-session"
            filePath={railPath}
            onBack={() => setRailPath(first)}
          />
        ) : (
          <FileTabView />
        )}
      </div>
    </main>
  );
}
createRoot(document.querySelector("#root")!).render(
  <SWRConfig
    value={{
      provider: () => new Map(),
      dedupingInterval: 0,
      revalidateOnFocus: false,
    }}
  >
    <GitPanelProvider>
      <PreviewFixture />
    </GitPanelProvider>
  </SWRConfig>,
);
