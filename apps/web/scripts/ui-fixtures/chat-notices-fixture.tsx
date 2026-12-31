import { useRef, useState } from "react";
import type { WebAgentUIMessage } from "@/app/types";
import {
  createSyntheticTerminalTextReceipt,
  syntheticTerminalTextPart,
} from "@/lib/chat/synthetic-terminal-text";
import { ChatMessageFeed } from "@/components/chat/chat-message-feed";
import { imageAttachmentToFilePart } from "@/lib/image-utils";
import { buildUserMessageFromComposerPayload } from "@/lib/chat/build-user-message";
import { sanitizeMessageForDatabase } from "@/lib/chat/sanitize-db-message";
import {
  ChatComposerGateNotice,
  ChatReconnectNotice,
  ChatTransportNotice,
} from "@/components/chat/chat-runtime-notices";
import { SandboxAdmissionNotice } from "@/components/sandbox/sandbox-admission-notice";
import {
  resolveChatWorkspaceActivity,
  resolveChatWorkspaceAdmissionPresentation,
} from "@/components/sandbox/workspace-admission-presentation";
import type { WorkspaceAdmission } from "@/components/sandbox/sandbox-admission-client";

import {
  PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  RETAINED_LEGACY_WORKSPACE_NOTICE,
} from "@/lib/sandbox/provisioning-blockers";

const stepBudgetText =
  "This turn reached its step limit before finishing. Saved progress is available; send a follow-up to continue.";
const repeatInterruptText =
  "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.";
const budgetReceipt = createSyntheticTerminalTextReceipt(
  "fixture-budget",
  "step-budget",
  stepBudgetText,
);
const interruptReceipt = createSyntheticTerminalTextReceipt(
  "fixture-interrupt",
  "setup-error",
  repeatInterruptText,
);
const limitReceipt = createSyntheticTerminalTextReceipt(
  "fixture-limit",
  "setup-blocked",
  "You've hit your 5-hour usage limit. Wait for the window to reset, upgrade your plan, or add $5 Extra Credits to keep going immediately.",
);
const capacityReceipt = createSyntheticTerminalTextReceipt(
  "fixture-capacity",
  "setup-blocked",
  "A workspace allocation needs verification.",
);
const legacyRecoveryReceipt = createSyntheticTerminalTextReceipt(
  "fixture-legacy-recovery",
  "setup-blocked",
  RETAINED_LEGACY_WORKSPACE_NOTICE,
);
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
const userImageFixture: WebAgentUIMessage[] = [
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- simulate PostgreSQL JSON message serialization
  JSON.parse(
    JSON.stringify(
      sanitizeMessageForDatabase(
        buildUserMessageFromComposerPayload(
          {
            text: "Continue the repository work.",
            files: [
              imageAttachmentToFilePart({
                id: "wide",
                mediaType: "image/png",
                filename: "wide-synthetic.png",
                dataUrl:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAABQCAIAAADnUzvSAAAB+UlEQVR4nO3TUQmAUADFUEP47bfB7F/hmWJcGIMTYbvO+0Ts/k7ErnlhQc0LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqAaWmxcWVAPLzQsLqoHl5oUF1cBy88KCamC5eWFBNbDcvLCgGlhuXlhQDSw3LyyoBpabFxZUA8vNCwuqgeXmhQXVwHLzwoJqYLl5YUE1sNy8sKAaWG5eWFANLDcvLKgGlpsXFlQDy80LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqAaWmxcWVAPLzQsLqoHl5oUF1cBy88KCamC5eWFBNbDcvLCgGlhuXlhQDSw3LyyoBpabFxZUA8vNCwuqgeXmhQXVwHLzwoJqYLl5YUE1sNy8sKAaWG5eWFANLDcvLKgGlpsXFlQDy80LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqAaWmxcWVAPLzQsLqoHl5oUF1cBy88KCamC5eWFBNbDcvLCgGlhuXlhQDSw3LyyoBpabFxZUA8vNCwuqgeXmhQXVwHLzwoJqYLl5YUE1sNy8sKAaWG5eWFANLDcvLKgGlpsXFlQDy80LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqB/W+r/5ZzG7kQAAAABJRU5ErkJggg==",
              }),
              imageAttachmentToFilePart({
                id: "tall",
                mediaType: "image/png",
                filename: "tall-synthetic.png",
                dataUrl:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAAFACAIAAACk0mzVAAABT0lEQVR4nO3PMQ0AMAgAMERwc0/Y/FsAGRw0qYFGv1qRv1eEsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDw5fAAEIG/+duSQjkAAAAASUVORK5CYII=",
              }),
              {
                type: "file",
                mediaType: "text/plain",
                filename: "synthetic.txt",
                url: "data:text/plain;base64,SGVsbG8=",
              },
            ],
          },
          "fixture-user-images",
        ),
      ),
    ),
  ) as WebAgentUIMessage,
  {
    id: "fixture-assistant-image",
    role: "assistant",
    parts: [
      {
        type: "file",
        mediaType: "image/png",
        filename: "assistant-synthetic.png",
        url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAABQCAIAAADnUzvSAAAB+UlEQVR4nO3TUQmAUADFUEP47bfB7F/hmWJcGIMTYbvO+0Ts/k7ErnlhQc0LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqAaWmxcWVAPLzQsLqoHl5oUF1cBy88KCamC5eWFBNbDcvLCgGlhuXlhQDSw3LyyoBpabFxZUA8vNCwuqgeXmhQXVwHLzwoJqYLl5YUE1sNy8sKAaWG5eWFANLDcvLKgGlpsXFlQDy80LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqAaWmxcWVAPLzQsLqoHl5oUF1cBy88KCamC5eWFBNbDcvLCgGlhuXlhQDSw3LyyoBpabFxZUA8vNCwuqgeXmhQXVwHLzwoJqYLl5YUE1sNy8sKAaWG5eWFANLDcvLKgGlpsXFlQDy80LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqAaWmxcWVAPLzQsLqoHl5oUF1cBy88KCamC5eWFBNbDcvLCgGlhuXlhQDSw3LyyoBpabFxZUA8vNCwuqgeXmhQXVwHLzwoJqYLl5YUE1sNy8sKAaWG5eWFANLDcvLKgGlpsXFlQDy80LC6qB5eaFBdXAcvPCgmpguXlhQTWw3LywoBpYbl5YUA0sNy8sqB/W+r/5ZzG7kQAAAABJRU5ErkJggg==",
      },
    ],
  },
];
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
    "waiting-error",
    "waiting-error-away",
    "uncertain",
    "uncertain-error",
  ].includes(state);
  const awaitingInput = state === "reserved-awaiting";
  const workspaceState =
    state.startsWith("reserved") ||
    state.startsWith("waiting") ||
    state.startsWith("uncertain");
  const admission = workspaceState
    ? state.startsWith("waiting")
      ? { ...reserved, status: "waiting" as const, position: 2 }
      : state.startsWith("uncertain")
        ? { ...reserved, status: "uncertain" as const }
        : reserved
    : null;
  const [statusRecovered, setStatusRecovered] = useState(false);
  const statusChecks = useRef(0);
  const statusError =
    (state.endsWith("-error") || state === "waiting-error-away") &&
    !statusRecovered
      ? "Workspace status could not be checked."
      : null;
  const checkStatus = async () => {
    statusChecks.current += 1;
    record("check-admission-status");
    await new Promise<void>((resolve) => {
      Object.assign(window, {
        fixtureRecoverAdmissionStatus: () => setStatusRecovered(true),
        fixtureReleaseAdmissionStatus: () => {
          Object.assign(window, {
            fixtureReleaseAdmissionStatus: undefined,
            fixtureRecoverAdmissionStatus: undefined,
          });
          resolve();
        },
      });
    });
    if (statusChecks.current > 1) setStatusRecovered(true);
  };
  const presentation = resolveChatWorkspaceAdmissionPresentation({
    admission,
    hasLiveTranscriptLine: active,
    awaitingInput,
    workerStartFailed: false,
    statusError,
    cancelError: null,
    cancelling: false,
  });
  const turns: WebAgentUIMessage[] = state.endsWith("terminal-stops")
    ? [
        user,
        {
          id: "fixture-budget",
          role: "assistant",
          parts: [...toolParts, syntheticTerminalTextPart(budgetReceipt)],
          metadata: {
            turnError: stepBudgetText,
            syntheticTerminalText: budgetReceipt,
          },
        },
        { ...user, id: "fixture-user-interrupt" },
        {
          id: "fixture-interrupt",
          role: "assistant",
          parts: [
            { type: "reasoning", text: "Saved reasoning", state: "done" },
            ...toolParts,
            syntheticTerminalTextPart(interruptReceipt),
          ],
          metadata: {
            turnError: repeatInterruptText,
            syntheticTerminalText: interruptReceipt,
          },
        },
        { ...user, id: "fixture-user-real-output" },
        {
          id: "fixture-real-output",
          role: "assistant",
          parts: [...toolParts, { type: "text", text: repeatInterruptText }],
          metadata: { turnError: repeatInterruptText },
        },
        { ...user, id: "fixture-user-partial" },
        {
          id: "fixture-partial",
          role: "assistant",
          parts: [
            ...toolParts,
            { type: "text", text: "Prior answer is still here." },
          ],
          metadata: { turnError: stepBudgetText },
        },
      ]
    : ["limits", "readonly-limits", "unowned-limits"].includes(state)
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
            parts: [syntheticTerminalTextPart(limitReceipt)],
            metadata: {
              turnErrorCode: "PLAN_WINDOW_LIMIT_REACHED",
              syntheticTerminalText: limitReceipt,
            },
          },
          { ...user, id: "fixture-user-three" },
          {
            id: "fixture-typed-capacity",
            role: "assistant",
            parts: [syntheticTerminalTextPart(capacityReceipt)],
            metadata: {
              turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED",
              syntheticTerminalText: capacityReceipt,
            },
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
              parts: [syntheticTerminalTextPart(legacyRecoveryReceipt)],
              metadata: {
                turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED",
                syntheticTerminalText: legacyRecoveryReceipt,
              },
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
          messages={
            state === "user-image-attachments" ? userImageFixture : turns
          }
          readOnly={state.startsWith("readonly-")}
          showStopNoticeAction={state !== "unowned-limits"}
          isStreaming={active}
          lastSendTimestamp={Date.now() - 22_000}
          workspaceStatusMessage={resolveChatWorkspaceActivity(
            presentation,
            state.endsWith("-error") || state === "waiting-error-away"
              ? "Starting workspace"
              : "Working",
          )}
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
            onCheckStatus={checkStatus}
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
        {state === "waiting-error-away" && (
          <button id="fixture-other-control" type="button">
            Other control
          </button>
        )}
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
