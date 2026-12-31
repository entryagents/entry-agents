import { parseExaImageResults } from "@entry-agents/agent/web-image-results";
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
import {
  buildAutomationTaskEnvelope,
  buildReviewTaskEnvelope,
} from "@/lib/automations/task-envelope";
import {
  buildManagedChatPresentation,
  projectManagedChatMessages,
} from "@/lib/chat/managed-chat-presentation";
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
const shortModel: ModelOption = {
  id: "fixture-short-model",
  label: "Gemini Flash",
  shortLabel: "Flash",
  provider: "google",
};
const estimatedModel: ModelOption = {
  ...shortModel,
  id: "fixture-estimated-model",
  cost: { input: 1, output: 2 },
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
  if (state === "web-search-image-mode") {
    const raw = {
      results: [
        {
          url: "https://publisher.example.com/page-a",
          title: "Source A",
          extras: {
            richImageLinks: [
              { url: "https://images.example.com/a.png", alt: "Synthetic A" },
            ],
          },
        },
        {
          url: "https://publisher.example.com/page-b",
          title: "Source B",
          extras: {
            richImageLinks: [
              { url: "https://images.example.com/b.png", alt: "Synthetic B" },
            ],
          },
        },
        {
          url: "https://publisher.example.com/page-c",
          title: "Source C",
          extras: { imageLinks: ["https://images.example.com/c.png"] },
        },
      ],
    };
    return [
      {
        id: "user",
        role: "user",
        parts: [{ type: "text", text: "Find web images" }],
      },
      {
        id: "assistant",
        role: "assistant",
        parts: [
          {
            type: "tool-web_search",
            toolCallId: "image-search",
            state: "output-available",
            input: { query: "Fixture images", mode: "images" },
            output: {
              success: true,
              results: raw.results.map((r) => ({
                url: r.url,
                title: r.title,
                excerpts: [],
                publish_date: null,
              })),
              images: parseExaImageResults(raw, () => false),
            },
          },
          { type: "text", text: "Here are the source images." },
        ],
      } as WebAgentUIMessage,
    ];
  }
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
function costFooterMessages(state: string): WebAgentUIMessage[] {
  const metadata: WebAgentUIMessage["metadata"] = {
    modelId:
      state === "cost-footer-short" || state === "cost-footer-today"
        ? shortModel.id
        : state === "cost-footer-estimated"
          ? estimatedModel.id
          : model.id,
    ...(state === "cost-footer-tokens" || state === "cost-footer-estimated"
      ? {
          totalMessageUsage: {
            inputTokens: state === "cost-footer-estimated" ? 1000 : 999999,
            outputTokens: state === "cost-footer-estimated" ? 1000 : 1000000,
            totalTokens: state === "cost-footer-estimated" ? 2000 : 1999999,
            inputTokenDetails: {
              noCacheTokens: undefined,
              cacheReadTokens: undefined,
              cacheWriteTokens: undefined,
            },
            outputTokenDetails: {
              textTokens: undefined,
              reasoningTokens: undefined,
            },
          },
        }
      : state === "cost-footer-no-breakdown"
        ? {}
        : {
            totalMessageCost:
              state === "cost-footer-large"
                ? 1234.56
                : state === "cost-footer-zero"
                  ? 0
                  : 0.0123,
          }),
  };
  return [
    {
      id: "user",
      role: "user",
      parts: [{ type: "text", text: "Check usage" }],
    },
    {
      id: "assistant",
      role: "assistant",
      metadata,
      parts: [{ type: "text", text: "Result retained." }],
    },
  ];
}
function parityMessages(state: string): {
  source: WebAgentUIMessage[];
  shown: WebAgentUIMessage[];
  taskId?: string;
} {
  const sha = "a".repeat(40);
  const managed =
    state === "managed-parity-review" || state === "managed-parity-automation";
  const raw =
    state === "managed-parity-review"
      ? buildReviewTaskEnvelope({
          customTask: false,
          repoOwner: "fixture",
          repoName: "repo",
          prNumber: 12,
          headSha: sha,
          sandboxChecks: false,
          requestedFocus: "Check the change",
          customRules: "Fixture hidden review rules",
        })
      : state === "managed-parity-automation"
        ? buildAutomationTaskEnvelope({
            name: "Fixture",
            prompt: "Check the build",
            executionMode: "sandbox_free",
            triggerType: "scheduled",
            timezone: "Africa/Lagos",
          })
        : "Check the build";
  const source: WebAgentUIMessage[] = [
    { id: "user", role: "user", parts: [{ type: "text", text: raw }] },
    {
      id: "assistant",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "Build result retained." },
      ],
    },
    {
      id: "followup",
      role: "user",
      parts: [{ type: "text", text: "Follow-up question." }],
    },
    {
      id: "followup-answer",
      role: "assistant",
      parts: [{ type: "text", text: "Follow-up answer." }],
    },
  ];
  if (state === "managed-parity-review") {
    source[1] = {
      id: "assistant",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "text", text: "Build result retained." },
        { type: "step-start" },
        { type: "reasoning", text: "Private terminal reasoning" },
        { type: "text", text: "Private terminal narration" },
        {
          type: "tool-submit_pr_review",
          toolCallId: "fixture-submit",
          state: "output-available",
          input: {},
          output: { private: "Private terminal arguments" },
        },
      ] as WebAgentUIMessage["parts"],
    };
  }
  const descriptor = !managed
    ? undefined
    : buildManagedChatPresentation(
        state === "managed-parity-review"
          ? {
              kind: "pr_review",
              repoOwner: "fixture",
              repoName: "repo",
              prNumber: 12,
              headSha: sha,
              triggerType: "pr_opened",
              publication: {
                runId: "review-run",
                status: "completed",
                verdict: "comment",
                summary: "Verified review result.",
                findings: [],
                githubReviewId: "123",
              },
            }
          : {
              kind: "automation",
              executionMode: "sandbox_free",
              triggerType: "scheduled",
            },
        source,
      );
  const shown = projectManagedChatMessages(source, descriptor, false);
  return {
    source,
    shown,
    taskId: shown !== source ? descriptor?.taskMessageId : undefined,
  };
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
  const costFooter = state.startsWith("cost-footer-");
  const parity = state.startsWith("managed-parity-")
    ? parityMessages(state)
    : undefined;
  return (
    <main
      style={{ width, maxWidth: "100%", margin: "0 auto" }}
      className="h-dvh overflow-y-auto"
    >
      <div className="mx-auto max-w-4xl overflow-hidden px-4 py-8">
        <OpenFileProvider onOpenFile={openFile}>
          <ChatMessageFeed
            messages={
              costFooter
                ? costFooterMessages(state)
                : (parity?.shown ?? messages(state))
            }
            managedTaskMessageId={parity?.taskId}
            session={
              parity
                ? {
                    kind:
                      state === "managed-parity-review" ||
                      state === "managed-parity-unprojected"
                        ? "pr_review"
                        : state === "managed-parity-automation"
                          ? "automation"
                          : "interactive",
                    readOnlyGithub: state === "managed-parity-readonly-github",
                  }
                : undefined
            }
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
            modelOptions={
              costFooter ? [model, shortModel, estimatedModel] : [model]
            }
            messageStartedAtMap={
              parity
                ? {
                    user: "2026-12-27T00:00:00Z",
                    assistant: "2026-12-27T00:00:00Z",
                  }
                : {
                    assistant:
                      state === "cost-footer-today"
                        ? new Date().toISOString()
                        : "2026-12-27T00:00:00Z",
                  }
            }
            messageDurationMap={{ assistant: 42000 }}
          />
        </OpenFileProvider>
      </div>
    </main>
  );
}
