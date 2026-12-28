import { SWRConfig } from "swr";
import { useSessionFiles } from "@/hooks/use-session-files";
import { WorkspaceFilesTab } from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-files-tab";
import { GitPanelProvider } from "@/app/sessions/[sessionId]/chats/[chatId]/git-panel-context";

export function installFileTreeFixture(state: string) {
  let mode = state;
  let pending: (() => void) | null = null;
  const calls: string[] = [];
  const files = Array.from({ length: 300 }, (_, i) => {
    const value = `file-${String(i).padStart(4, "0")}-${i === 299 ? "very-long-filename-".repeat(5) : "fixture"}.md`;
    return { value, display: value, isDirectory: false };
  });
  Object.assign(window, {
    fixtureFileTreeCalls: calls,
    fixtureTreeMode: (next: string) => {
      mode = next;
      pending?.();
    },
  });
  window.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.origin);
      calls.push(url.pathname);
      if ((init?.method ?? "GET") !== "GET")
        return Response.json({ error: "blocked mutation" }, { status: 405 });
      if (url.pathname === "/api/sessions/fixture-session/files/content") {
        const path = url.searchParams.get("path") ?? "";
        return Response.json({
          path,
          content: "fixture",
          size: 7,
          kind: "text",
        });
      }
      if (url.pathname !== "/api/sessions/fixture-session/files")
        return Response.json({ error: "unmocked" }, { status: 404 });
      if (mode === "held")
        await new Promise<void>((resolve) => {
          pending = resolve;
        });
      if (mode === "error")
        return Response.json({ error: "" }, { status: 503 });
      if (mode === "malformed")
        return Response.json({
          files: [{ value: null, display: "bad", isDirectory: false }],
        });
      const listed =
        mode === "large"
          ? files
          : mode === "empty"
            ? []
            : [
                {
                  value: "README.md",
                  display: "README.md",
                  isDirectory: false,
                },
                {
                  value: mode === "updated" ? "new.md" : "old.md",
                  display: mode === "updated" ? "new.md" : "old.md",
                  isDirectory: false,
                },
              ];
      return Response.json({ files: listed });
    },
    { preconnect: () => {} },
  );
  function Tree() {
    const connected = state !== "inactive";
    const { files, isLoading, error, refresh } = useSessionFiles(
      "fixture-session",
      connected,
    );
    const props = { filesError: error };
    return (
      <main
        className="sable-rail rail-col h-dvh w-full min-w-0 overflow-hidden"
        data-tree-fixture
      >
        <WorkspaceFilesTab
          sessionId="fixture-session"
          files={files}
          filesLoading={isLoading}
          refreshFiles={refresh}
          hasSandbox={connected}
          {...props}
        />
      </main>
    );
  }
  return function Fixture() {
    return (
      <SWRConfig
        value={{
          provider: () => new Map(),
          revalidateOnFocus: false,
          shouldRetryOnError: false,
          dedupingInterval: 0,
        }}
      >
        <GitPanelProvider>
          <Tree />
        </GitPanelProvider>
      </SWRConfig>
    );
  };
}
