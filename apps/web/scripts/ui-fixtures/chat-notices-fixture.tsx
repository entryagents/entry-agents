import type { WebAgentUIMessage } from "@/app/types";
import { ChatMessageFeed } from "@/components/chat/chat-message-feed";
import {
  ChatComposerGateNotice,
  ChatReconnectNotice,
  ChatTransportNotice,
} from "@/components/chat/chat-runtime-notices";
import { SandboxAdmissionNotice } from "@/components/sandbox/sandbox-admission-notice";
import { resolveChatWorkspaceAdmissionPresentation } from "@/components/sandbox/workspace-admission-presentation";
import type { WorkspaceAdmission } from "@/components/sandbox/sandbox-admission-client";

import {
  PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  RETAINED_LEGACY_WORKSPACE_NOTICE,
} from "@/lib/sandbox/provisioning-blockers";

const reserved: WorkspaceAdmission = {
  queueId: "fixture-admission",
  status: "reserved",
  position: 0,
};
const user: WebAgentUIMessage = {
  id: "fixture-user",
  role: "user",
  parts: [{ type: "text", text: "Continue the repository work." }],
};
const toolParts = Array.from(
  { length: 3 },
  (_, i) =>
    ({
      type: "tool-read",
      state: "output-available",
      toolCallId: `fixture-read-${i}`,
      input: { filePath: `src/file-${i}.ts` },
      output: {
        success: true,
        path: `src/file-${i}.ts`,
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        content: "Fixture result",
      },
    }) as WebAgentUIMessage["parts"][number],
);

export function ChatNoticesFixture({
  state,
  width,
  record,
}: {
  state: string;
  width: string;
  record: (kind: string, value?: unknown) => void;
}) {
  const active = [
    "reserved-live",
    "reserved-awaiting",
    "reserved-error",
    "waiting",
    "uncertain",
  ].includes(state);
  const awaitingInput = state === "reserved-awaiting";
  const workspaceState =
    state.startsWith("reserved") ||
    state === "waiting" ||
    state === "uncertain";
  const admission = workspaceState
    ? state === "waiting"
      ? { ...reserved, status: "waiting" as const, position: 2 }
      : state === "uncertain"
        ? { ...reserved, status: "uncertain" as const }
        : reserved
    : null;
  const statusError =
    state === "reserved-error"
      ? "Workspace status could not be checked."
      : null;
  const presentation = resolveChatWorkspaceAdmissionPresentation({
    admission,
    hasLiveTranscriptLine: active,
    awaitingInput,
    workerStartFailed: false,
    statusError,
    cancelError: null,
    cancelling: false,
  });
  const turns: WebAgentUIMessage[] = [
    "limits",
    "readonly-limits",
    "unowned-limits",
  ].includes(state)
    ? [
        user,
        {
          id: "fixture-limit",
          role: "assistant",
          parts: [
            { type: "text", text: "Partial answer survives." },
            ...toolParts,
          ],
          metadata: { windowExhausted: true },
        },
        { ...user, id: "fixture-user-two" },
        {
          id: "fixture-typed-limit",
          role: "assistant",
          parts: [
            {
              type: "text",
              text: "You've hit your 5-hour usage limit. Wait for the window to reset, upgrade your plan, or add $5 Extra Credits to keep going immediately.",
            },
          ],
          metadata: { turnErrorCode: "PLAN_WINDOW_LIMIT_REACHED" },
        },
        { ...user, id: "fixture-user-three" },
        {
          id: "fixture-typed-capacity",
          role: "assistant",
          parts: [
            {
              type: "text",
              text: "A workspace allocation needs verification.",
            },
          ],
          metadata: { turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED" },
        },
      ]
    : ["recovery", "readonly-recovery"].includes(state)
      ? [
          user,
          {
            id: "fixture-recovery",
            role: "assistant",
            parts: [
              { type: "text", text: "Partial answer survives." },
              ...toolParts,
            ],
            metadata: {
              turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED",
              turnError: PROVISIONING_RECOVERY_REQUIRED_NOTICE,
            },
          },
          { ...user, id: "fixture-recovery-user-two" },
          {
            id: "fixture-legacy-recovery",
            role: "assistant",
            parts: [{ type: "text", text: RETAINED_LEGACY_WORKSPACE_NOTICE }],
            metadata: { turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED" },
          },
        ]
      : active
        ? [user, { id: "fixture-agent", role: "assistant", parts: toolParts }]
        : [user];
  return (
    <main
      id="chat-notices-fixture"
      className="mx-auto flex h-screen min-w-0 flex-col"
      style={{ width, maxWidth: "100%" }}
    >
      <div id="fixture-transcript" className="flex-1 overflow-y-auto px-3 py-3">
        <ChatMessageFeed
          messages={turns}
          readOnly={state.startsWith("readonly-")}
          showStopNoticeAction={state !== "unowned-limits"}
          isStreaming={active}
          lastSendTimestamp={Date.now() - 22_000}
          workspaceStatusMessage={
            presentation.startingInTranscript ? "Starting workspace" : "Working"
          }
          workspaceStarting={presentation.startingInTranscript}
          isAwaitingInput={awaitingInput}
        />
      </div>
      <div id="fixture-composer-notices" className="space-y-2 px-3 pb-3">
        {admission && presentation.showAdmissionNotice && (
          <SandboxAdmissionNotice
            admission={admission}
            workerStartFailed={false}
            statusError={statusError}
            cancelError={null}
            cancelling={false}
            onCancel={() => record("cancel")}
            onRetry={(queueId) => record("retry-admission", queueId)}
          />
        )}
        {state === "transport" && (
          <ChatTransportNotice
            error={new Error("Provider HTTP 503 fixture-internal")}
            onRetry={() => record("retry")}
          />
        )}
        {state === "reconnecting" && <ChatReconnectNotice />}
        <div className="sable-cmp-card overflow-hidden">
          {state === "gate" && (
            <ChatComposerGateNotice
              reason="Model requires a paid plan"
              onSwitchToFreeModel={() => record("free-model")}
              onViewOptions={() => record("view-options")}
            />
          )}
          <div className="h-20 p-3 text-muted-foreground text-sm">
            Fixture composer
          </div>
        </div>
      </div>
    </main>
  );
}
