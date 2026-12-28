import { ChatMessageFeed } from "@/components/chat/chat-message-feed";
import { OpenFileProvider } from "@/components/tool-call/open-file-context";
import { SessionRow } from "@/components/sidebar/session-row";
import {
  Sidebar,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import type { WebAgentUIMessage } from "@/app/types";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import type { ModelOption } from "@/lib/model-options";

const path =
  "apps/web/app/sessions/really-long-folder/another-long-folder/very-long-file-name.tsx";
const model: ModelOption = {
  id: "fixture-long-model",
  label:
    "An extremely long model name for gateway inference and deep reasoning",
  shortLabel: "An extremely long model name for gateway inference",
  provider: "anthropic",
};
const longPrompt = Array.from(
  { length: 24 },
  (_, i) =>
    `Fixture prompt line ${i + 1}: review the repository and preserve the recorded evidence.`,
).join("\n");
const answer = `## Result

Open [${path}](#workspace-file=${encodeURIComponent(path)}).

A long identifier: ${"a".repeat(160)}

| Field | Value |
| --- | --- |
| File | ${path} |
| Hash | ${"b".repeat(100)} |

\`\`\`ts
const longIdentifier = "${"x".repeat(160)}";
\`\`\`

Final result retained.`;
const reasoning = Array.from(
  { length: 20 },
  (_, i) => `Reasoning fixture line ${i}: inspect evidence before deciding.`,
).join("\n");
function messages(state: string): WebAgentUIMessage[] {
  return [
    { id: "user", role: "user", parts: [{ type: "text", text: longPrompt }] },
    {
      id: "assistant",
      role: "assistant",
      metadata: {
        modelId: model.id,
        totalMessageCost: 0.0123,
        tps: 120,
        ...(state === "failed"
          ? {
              turnError:
                "Fixture tool failed after preserving output: " +
                "f".repeat(180),
            }
          : {}),
      },
      parts: [
        { type: "reasoning", text: reasoning, state: "done" },
        {
          type: "tool-bash",
          toolCallId: "bash1",
          state: "output-available",
          input: { command: "echo fixture-" + "q".repeat(140) },
          output: {
            success: true,
            stdout: "Result " + "z".repeat(200),
            stderr: "",
            exitCode: 0,
          },
        } as WebAgentUIMessage["parts"][number],
        {
          type: "tool-read",
          toolCallId: "read1",
          state: "output-available",
          input: { filePath: path },
          output: {
            success: true,
            path,
            totalLines: 1,
            startLine: 1,
            endLine: 1,
            content: "const example = " + "r".repeat(180),
          },
        } as WebAgentUIMessage["parts"][number],
        { type: "text", text: answer, state: "done" },
        ...(state === "active"
          ? [
              {
                type: "reasoning" as const,
                text: "Processing fixture",
                state: "streaming" as const,
              },
            ]
          : []),
      ],
    },
    ...(["queued", "awaiting", "reconnect"].includes(state)
      ? [
          {
            id: "pending-user",
            role: "user" as const,
            parts: [
              { type: "text" as const, text: "Follow-up fixture prompt" },
            ],
          },
        ]
      : []),
  ];
}
const session: SessionWithUnread = {
  id: "fixture-session",
  projectId: null,
  title:
    "A very long repository session name for testing compact history layout and focus",
  status: "running",
  repoOwner: "example",
  repoName: "repository",
  branch: "main",
  linesAdded: 0,
  linesRemoved: 0,
  prNumber: null,
  prStatus: null,
  createdAt: new Date("2026-12-27T00:00:00Z"),
  lastActivityAt: new Date("2026-12-27T00:00:00Z"),
  kind: "interactive",
  hasUnread: true,
  hasStreaming: true,
  latestChatId: "fixture-chat",
};
export function TranscriptFixture({
  surface,
  state,
  width,
  record,
}: {
  surface: string;
  state: string;
  width: string;
  record: (kind: string, value?: unknown) => void;
}) {
  if (surface === "sidebar-row" && state === "repair-share") {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => record("clipboard", text) },
    });
    return (
      <SidebarProvider>
        <Sidebar>
          <div className="pt-12 px-2">
            <SessionRow
              session={session}
              shareChatId="fixture-older-chat"
              isActive
              isPending={false}
              onSessionClick={(s) => record("session-open", s.id)}
              onSessionPrefetch={() => {}}
              onRenameSession={async (id, title) =>
                record("rename", { id, title })
              }
              onArchiveSession={(s) => record("archive", s.id)}
              onUnarchiveSession={(s) => record("unarchive", s.id)}
            />
          </div>
        </Sidebar>
        <SidebarTrigger />
      </SidebarProvider>
    );
  }
  if (surface === "sidebar-row")
    return (
      <SidebarProvider>
        <div style={{ width, maxWidth: "100%" }} className="px-2">
          <SessionRow
            session={session}
            isActive={false}
            isPending={state === "pending"}
            onSessionClick={(s) => record("session-open", s.id)}
            onSessionPrefetch={() => {}}
            onRenameSession={async (id, title) =>
              record("rename", { id, title })
            }
            onArchiveSession={(s) => record("archive", s.id)}
            onUnarchiveSession={(s) => record("unarchive", s.id)}
          />
        </div>
      </SidebarProvider>
    );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => record("clipboard", text) },
  });
  const openFile = (file: string) => record("open-file", file);
  return (
    <main
      style={{ width, maxWidth: "100%", margin: "0 auto" }}
      className="h-dvh overflow-y-auto"
    >
      <div className="mx-auto max-w-4xl overflow-hidden px-4 py-8">
        <OpenFileProvider onOpenFile={openFile}>
          <ChatMessageFeed
            messages={messages(state)}
            isStreaming={state === "active"}
            isAwaitingInput={state === "awaiting"}
            showThinkingIndicator={state === "queued" || state === "reconnect"}
            workspaceStatusMessage={
              state === "queued"
                ? "Waiting for workspace"
                : state === "reconnect"
                  ? "Reconnecting"
                  : "Working"
            }
            readOnly={state === "readonly"}
            onOpenFile={openFile}
            onCopyUserMessage={(id, text) => record("copy-user", { id, text })}
            onCopyAssistantMessage={(id, text) =>
              record("copy-assistant", { id, text })
            }
            onEditUserMessage={(id) => record("edit", id)}
            onResendUserMessage={(id) => record("retry", id)}
            onDeleteMessage={(id) => record("delete", id)}
            onForkAssistantMessage={(id) => record("fork", id)}
            modelOptions={[model]}
            messageStartedAtMap={{ assistant: "2026-12-27T00:00:00Z" }}
            messageDurationMap={{ assistant: 42000 }}
          />
        </OpenFileProvider>
      </div>
    </main>
  );
}
