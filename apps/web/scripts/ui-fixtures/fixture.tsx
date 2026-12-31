import { ChatMessageFeed } from "@/components/chat/chat-message-feed";
import { OpenFileProvider } from "@/components/tool-call/open-file-context";
import { UpgradeLimitModal } from "@/components/billing/upgrade-limit-modal";
import { ComputeSpecToggle } from "@/components/billing/compute-spec-toggle";
import { useUpgradeLimitModal } from "@/app/sessions/[sessionId]/chats/[chatId]/hooks/use-upgrade-limit-modal";
import { installFileTreeFixture } from "./workspace-file-tree-fixture";
import { installWorkspaceRemainingFixture } from "./workspace-remaining-fixture";
import { installPublicFixture } from "./public-ui-fixture";
import { TranscriptFixture } from "./transcript-fixture";
import {
  AdmissionReadOnlyFixture,
  ChatNoticesFixture,
} from "./chat-notices-fixture";
import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { ChatComposerGateNotice } from "@/components/chat/chat-runtime-notices";
import { useModelOptions } from "@/hooks/use-model-options";
import {
  resolveComposerGate,
  showHeaderContext,
} from "@/lib/chat/composer-gate";
import { SessionHeader } from "@/app/sessions/[sessionId]/chats/[chatId]/session-header";
import { SessionLayoutContext } from "@/app/sessions/[sessionId]/session-layout-context";
import { SidebarProvider } from "@/components/ui/sidebar";
import { installManagedFixture } from "./managed-fixture";
import type { UIMessage } from "ai";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { createRoot } from "react-dom/client";
import { SWRConfig, useSWRConfig } from "swr";
import type { WebAgentUIMessage } from "@/app/types";
import { Providers } from "@/app/providers";
import { ChatComposer } from "@/app/sessions/[sessionId]/chats/[chatId]/components/chat-composer";
import {
  GitPanelProvider,
  useGitPanel,
} from "@/app/sessions/[sessionId]/chats/[chatId]/git-panel-context";
import { ReviewProvider } from "@/app/sessions/[sessionId]/chats/[chatId]/review-context";
import {
  WorkspaceReviewTab,
  type WorkspaceReviewTabProps,
} from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-review-tab";
import { WorkspaceContextTab } from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/workspace-context-tab";
import { VersionSwitcherDropdown } from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/version-switcher-dropdown";
import { ConversationFileSummaryPanel } from "@/components/chat/conversation-file-summary-panel";
import { ContextUsageHeaderButton } from "@/components/context-usage-header-button";
import { useModelSelectorContextInfo } from "@/components/model-selector-context-view";
import { useIsMobile } from "@/hooks/use-mobile";
import type { DiffFile } from "@/lib/diff/compute-diff";
import type { ModelOption } from "@/lib/model-options";
import "@/app/sessions/[sessionId]/chats/[chatId]/workspace/rail.css";

const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "idle";
const surface = params.get("surface") ?? "composer";
const offlineComposer =
  state.startsWith("offline-composer-") || state.startsWith("offline-usage-");
let offlineFixtureRejectSend = false;
if (offlineComposer) {
  let online = false;
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => online,
  });
  Object.assign(window, {
    fixtureComposerConnection: (next: boolean, notify = true) => {
      online = next;
      if (notify) window.dispatchEvent(new Event(next ? "online" : "offline"));
    },
    fixtureRejectNextComposerSend: () => {
      offlineFixtureRejectSend = true;
    },
  });
}
const theme = params.get("theme") === "dark" ? "dark" : "light";
const width = params.get("width") ?? "100%";
const noop = () => {};
localStorage.setItem("entry-theme", theme);
document.documentElement.classList.toggle("dark", theme === "dark");

const paths = [
  "apps/web/app/really-long-workspace-directory/another-nested-long-package/component-with-a-very-long-file-name.tsx",
  "src/components/render/another-feature.ts",
  "src/old/deleted-file.ts",
  "src/notes/setup.md",
];
const livePath = "src/current/live-only.ts";
const cwd = "/home/boxd/workspace";
const calls: [string, unknown][] = [];
// Deliberately exposed only by this standalone, loopback-served fixture.
Object.assign(window, { fixtureCalls: calls });
const record = (kind: string, value: unknown = true) => {
  calls.push([kind, value]);
};

const model: ModelOption = {
  id: "fixture-model",
  label: "A very long model name for mobile and split panels",
  shortLabel: "A very long model name for mobile and split panels",
  provider: "anthropic",
  contextWindow: 100_000,
  reasoningEffortLevels: [{ value: "high", label: "High" }],
  defaultReasoningEffort: "high",
};
const switchA: ModelOption = {
  id: "fixture-a",
  label: "Fixture A",
  shortLabel: "Fixture A",
  provider: "anthropic",
  contextWindow: 1_000_000,
};
const switchB: ModelOption = {
  id: "fixture-b",
  label: "Fixture B",
  shortLabel: "Fixture B",
  provider: "openai",
  contextWindow: 128_000,
};
const switchUnknown: ModelOption = {
  id: "fixture-no-limit",
  label: "Fixture no limit",
  shortLabel: "Fixture no limit",
  provider: "fixture",
};
const switchOptions = [switchA, switchB, switchUnknown];
function receipt(
  id: string,
  modelId: string,
  tokens: number,
): WebAgentUIMessage {
  return {
    id,
    role: "assistant",
    parts: [],
    metadata: {
      modelId,
      lastStepUsage: {
        inputTokens: tokens,
        outputTokens: 0,
        totalTokens: tokens,
        inputTokenDetails: {
          noCacheTokens: tokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
      },
    },
  };
}
const contextMessages: WebAgentUIMessage[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "Fixture prompt" }] },
  {
    id: "a1",
    role: "assistant",
    parts: [],
    metadata: {
      modelId: model.id,
      lastStepUsage: {
        inputTokens: 89_000,
        outputTokens: 6_000,
        totalTokens: 95_000,
        cachedInputTokens: 0,
        inputTokenDetails: {
          noCacheTokens: state === "unknown-cache" ? 89_000 : 87_000,
          cacheReadTokens: 0,
          cacheWriteTokens: state === "unknown-cache" ? undefined : 2_000,
        },
        outputTokenDetails: { textTokens: 6_000, reasoningTokens: 0 },
        raw:
          state === "unknown-cache"
            ? undefined
            : {
                prompt_tokens: 89_000,
                completion_tokens: 6_000,
                total_tokens: 95_000,
                prompt_tokens_details: {
                  cached_tokens: 0,
                  cache_write_tokens: 2_000,
                },
              },
      },
    },
  },
];

function UsageCheckBody() {
  const { creditGate, freeTierGate } = useModelOptions({
    initialModelOptions: [model],
  });
  const { mutate } = useSWRConfig();
  const { headerActionsRef } = useGitPanel();
  const [headerNode, setHeaderNode] = useState<HTMLDivElement | null>(null);
  useEffect(() => setHeaderNode(headerActionsRef.current), [headerActionsRef]);
  const [busy, setBusy] = useState(state.includes("busy"));
  const mobile = useIsMobile();
  const gate = resolveComposerGate(freeTierGate, creditGate, null);
  const contextInfo = useModelSelectorContextInfo({
    messages: contextMessages,
    modelId: model.id,
    modelOptions: [model],
    isBusy: busy,
  });
  return (
    <main
      style={{ width, maxWidth: "100%" }}
      data-fixture-gate={
        gate?.transient ? "transient" : gate ? "hard" : "clear"
      }
    >
      <SessionHeader />
      {headerNode &&
        showHeaderContext({
          archived: false,
          archivedReview: false,
          gate,
        }) &&
        createPortal(
          <ContextUsageHeaderButton
            variant="popover"
            messages={contextMessages}
            modelId={model.id}
            modelOptions={[model]}
          />,
          headerNode,
        )}
      <div className="p-2">
        <ChatComposer
          isArchived={false}
          isChatInFlight={busy}
          hasPendingResponse={busy}
          composerGate={gate}
          modelId={model.id}
          reasoningEffort="high"
          modelOptions={[model]}
          modelOptionsLoading={false}
          isFreeTierLocked={false}
          freePlanModelId={null}
          freeTierAllowedModelIds={[]}
          onModelChange={noop}
          onReasoningEffortChange={noop}
          onUpgradeRequired={() => record("upgrade")}
          permissionMode="ask"
          isTogglingPermissionMode={false}
          onPermissionModeChange={() => record("permission")}
          files={[]}
          filesLoading={false}
          skills={[]}
          skillsLoading={false}
          pendingQuestions={[]}
          hasPendingQuestion={false}
          onSubmitQuestionAnswers={noop}
          onCancelQuestion={noop}
          queuedCount={0}
          inboxUnreadCount={0}
          isSendingInbox={false}
          onSubmitMessage={(v) => {
            record("send", v);
            return true;
          }}
          onEnqueueMessage={(v) => {
            record("queue", v);
            return true;
          }}
          onSendInboxMessage={async (v) => {
            record("inbox", v);
            return true;
          }}
          onStopStream={() => {
            record("stop");
            setBusy(false);
          }}
          initialDraftText="Preserve draft"
          contextInfo={contextInfo}
          contextUsageSlot={
            !mobile && (!gate || gate.transient) ? (
              <ContextUsageHeaderButton
                variant="panel"
                messages={contextMessages}
                modelId={model.id}
                modelOptions={[model]}
                onOpenContextPanel={noop}
              />
            ) : null
          }
          overlaySlot={
            gate && (
              <ChatComposerGateNotice
                reason={gate.reason}
                transient={gate.transient}
                onRetry={() => {
                  fixtureUsageRetryCount += 1;
                  fixtureUsageAvailable = fixtureUsageRetryCount > 1;
                  return mutate("/api/models");
                }}
              />
            )
          }
        />
      </div>
    </main>
  );
}
function UsageCheckFixture() {
  const [sessionTitle, setSessionTitle] = useState(
    "Build Multi-Creator Video Platform",
  );
  return (
    <SWRConfig
      value={{
        provider: () => new Map(),
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      <SidebarProvider defaultOpen={false}>
        <GitPanelProvider>
          <SessionLayoutContext.Provider
            value={{
              session: {
                id: "fixture-session",
                title: sessionTitle,
                repoName: null,
                repoOwner: null,
                cloneUrl: null,
                branch: null,
                status: "running",
                kind: "interactive",
                prNumber: null,
                prStatus: null,
                linesAdded: 0,
                linesRemoved: 0,
              },
              chats: [],
              chatsLoading: false,
              createChat: () => {
                throw new Error("Fixture only");
              },
              switchChat: noop,
              deleteChat: async () => {},
              renameChat: async () => {},
              renameSessionTitle: async (title) => {
                calls.push(["header-rename", title]);
                setSessionTitle(title);
              },
            }}
          >
            <UsageCheckBody />
          </SessionLayoutContext.Provider>
        </GitPanelProvider>
      </SidebarProvider>
    </SWRConfig>
  );
}

function ComposerFixture() {
  return (
    <SWRConfig
      value={{
        provider: () => new Map(),
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      <ComposerBody />
    </SWRConfig>
  );
}

function ComposerBody() {
  const { mutate } = useSWRConfig();
  useEffect(() => {
    if (!state.startsWith("credit-notice")) return;
    Object.assign(window, {
      fixtureSwitchAuthAccount: async (account: string | null) => {
        fixtureAuthAccount = account;
        await mutate("/api/auth/info");
      },
      fixtureSetBillingMode: async (
        mode: "error" | "recovered" | "wrongAccount" | "newPlan",
        refresh: boolean,
      ) => {
        fixtureBillingMode = mode;
        if (refresh)
          await mutate(["/api/billing/me", fixtureAuthAccount]).catch(
            () => undefined,
          );
      },
      fixtureRefreshModelCredit: async () => await mutate("/api/models"),
      fixtureRefreshBillingCredit: async () =>
        await mutate(["/api/billing/me", fixtureAuthAccount]),
      fixtureSetAuthError: async (failed: boolean) => {
        fixtureAuthError = failed;
        await mutate("/api/auth/info").catch(() => undefined);
      },
    });
  }, [mutate]);
  const busy =
    state === "busy" ||
    state === "stop" ||
    state === "offline-composer-queue" ||
    state === "offline-composer-inbox" ||
    state === "offline-composer-stop";
  const pending = state === "pending";
  const gated = state === "gate";
  const mobile = useIsMobile();
  const isSwitch =
    state === "switch-model" || state.startsWith("credit-notice");
  const [switchModel, setSwitchModel] = useState(switchA.id);
  const [switchMessages, setSwitchMessages] = useState<WebAgentUIMessage[]>(
    () => [receipt("a", "fixture-a", 110_000)],
  );
  const [panelOpen, setPanelOpen] = useState(false);
  useEffect(() => {
    if (!isSwitch) return;
    Object.assign(window, {
      fixtureReceiptB: () =>
        setSwitchMessages((prev) => [
          ...prev,
          receipt("b", "fixture-b", 51_000),
        ]),
      fixtureZeroB: () =>
        setSwitchMessages((prev) => [...prev, receipt("zero", "fixture-b", 0)]),
      fixtureReceiptUnknown: () =>
        setSwitchMessages((prev) => [
          ...prev,
          receipt("unknown", "fixture-unlisted", 40_000),
        ]),
      fixtureReceiptNoLimit: () =>
        setSwitchMessages((prev) => [
          ...prev,
          receipt("explicit-no-limit", "fixture-no-limit", 28_000),
        ]),
      fixtureReceiptNoIdentity: () =>
        setSwitchMessages((prev) => [
          ...prev,
          receipt("unidentified", "", 32_000),
        ]),
      fixtureCompaction: () =>
        setSwitchMessages((prev) => [
          ...prev,
          {
            ...receipt("compact", "", 10_000),
            metadata: {
              ...receipt("compact", "", 10_000).metadata,
              isCompactionNotice: true,
            },
          },
        ]),
    });
  }, [isSwitch]);
  const activeModelId = isSwitch ? switchModel : model.id;
  const activeModels =
    state === "credit-notice-effort"
      ? switchOptions.map((option) =>
          option.id === "fixture-b"
            ? {
                ...option,
                reasoningEffortLevels: [{ value: "high", label: "High" }],
                defaultReasoningEffort: "high",
              }
            : option,
        )
      : isSwitch
        ? switchOptions
        : [model];
  const context = isSwitch
    ? switchMessages
    : state === "awaiting"
      ? []
      : contextMessages;
  const contextInfo = useModelSelectorContextInfo({
    messages: context,
    modelId: activeModelId,
    modelOptions: activeModels,
    onCompact: gated ? undefined : () => record("compact"),
    isCompacting: state === "compacting",
    isBusy: busy || pending,
  });
  return (
    <main
      style={{
        width,
        maxWidth: "100%",
        margin: "0 auto",
        padding: surface === "reading-layout" ? 0 : 8,
      }}
    >
      <ChatComposer
        isArchived={false}
        isChatInFlight={busy}
        hasPendingResponse={busy || pending}
        composerGate={gated ? { reason: "Usage window reached" } : null}
        modelId={activeModelId}
        reasoningEffort="high"
        modelOptions={activeModels}
        modelOptionsLoading={false}
        isFreeTierLocked={false}
        freePlanModelId={null}
        freeTierAllowedModelIds={[]}
        onModelChange={isSwitch ? setSwitchModel : noop}
        onReasoningEffortChange={noop}
        onUpgradeRequired={noop}
        permissionMode={busy ? "fullAccess" : "ask"}
        isTogglingPermissionMode={false}
        onPermissionModeChange={(v) => record("permission", v)}
        files={[]}
        filesLoading={false}
        skills={[]}
        skillsLoading={false}
        pendingQuestions={[]}
        hasPendingQuestion={false}
        onSubmitQuestionAnswers={noop}
        onCancelQuestion={noop}
        queuedCount={5}
        inboxUnreadCount={2}
        isSendingInbox={false}
        onSubmitMessage={(v) => {
          record("send", v);
          if (offlineFixtureRejectSend) {
            offlineFixtureRejectSend = false;
            return false;
          }
          return true;
        }}
        onEnqueueMessage={(v) => {
          record("queue", v);
          return true;
        }}
        onSendInboxMessage={async (v) => {
          record("inbox", v);
          return true;
        }}
        onStopStream={() => record("stop")}
        onRunShellCommand={
          state === "offline-composer-shell"
            ? (text) => record("shell", text)
            : undefined
        }
        initialDraftText={
          state === "stop" || state === "offline-composer-stop"
            ? ""
            : state === "offline-composer-shell"
              ? "!echo fixture-only"
              : gated
                ? "A draft must remain legible"
                : busy
                  ? "A draft to queue"
                  : pending
                    ? "A draft to queue"
                    : "Continue working on the current task"
        }
        contextInfo={contextInfo}
        contextUsageSlot={
          gated || mobile ? null : (
            <ContextUsageHeaderButton
              variant="panel"
              messages={context}
              modelId={activeModelId}
              modelOptions={activeModels}
              onOpenContextPanel={() => {
                record("context");
                if (isSwitch) setPanelOpen(true);
              }}
            />
          )
        }
        overlaySlot={
          gated ? (
            <div
              role="status"
              className="border-b border-border px-4 py-3 text-xs"
            >
              Usage window reached · Review options
            </div>
          ) : null
        }
      />
      {isSwitch && panelOpen ? (
        <div className="sable-rail" style={{ height: 500, marginTop: 8 }}>
          <WorkspaceContextTab
            messages={context}
            modelId={activeModelId}
            modelOptions={activeModels}
          />
        </div>
      ) : null}
    </main>
  );
}

function toolPart(kind: string, path: string, index: number) {
  return {
    type: `tool-${kind}`,
    toolCallId: `fixture-tool-${index}`,
    state: "output-available",
    input: {
      filePath: `${cwd}/${path}`,
      ...(kind === "edit"
        ? { oldString: "const mode = 'old';", newString: "const mode = 'new';" }
        : kind === "write"
          ? { content: "export const example = 1;\nexport const second = 2;" }
          : {}),
    },
    output: { success: true, startLine: 3 },
  };
}
const recordedParts: unknown[] = [
  toolPart("edit", paths[0], 0),
  toolPart("write", paths[1], 1),
  toolPart("delete", paths[2], 2),
  toolPart("apply_patch", paths[3], 3),
];
if (state === "commit" || state === "loading") {
  recordedParts.push({
    type: "data-commit",
    data: { status: "success", committed: true, commitSha: "a".repeat(40) },
  });
}
// Persisted UI parts are JSON; this fixture exercises the real historical
// parser against representative stored shapes rather than a fake resolver.
const messages = [
  { id: "first", role: "assistant", parts: recordedParts },
  { id: "second", role: "assistant", parts: [toolPart("write", livePath, 4)] },
] as UIMessage[];
function patch(path: string, body: string) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;
}
const liveFiles: DiffFile[] = [
  {
    path: livePath,
    status: "added",
    additions: 1,
    deletions: 0,
    diff: patch(livePath, "+export const live = 1;"),
  },
];
const commitFiles: DiffFile[] = [
  {
    path: paths[0],
    status: "modified",
    additions: 1,
    deletions: 1,
    diff: patch(paths[0], "-const mode = 'old';\n+const mode = 'new';"),
  },
];

// No API request can reach Entry. Server actions are separately replaced at
// bundling time; the browser driver also blocks every non-loopback request.
let fixtureUsageAvailable = false;
let fixtureUsageRetryCount = 0;
let fixtureShareId: string | null = null;
let fixtureShareChecks = 0;
let fixtureCreditMultiplier = 0.5;
let fixtureCreditBalance: number | null = 320;
let fixtureCreditAccount = "fixture-credit-owner";
let fixtureAuthAccount: string | null = "fixture-credit-owner";
let fixtureAuthError = false;
let fixtureBillingMode:
  | "initial"
  | "error"
  | "recovered"
  | "wrongAccount"
  | "newPlan" = "initial";
if (state.startsWith("credit-notice")) {
  localStorage.removeItem("entry:model-credit-notice:v1:fixture-credit-owner");
  localStorage.removeItem("entry:model-credit-notice:v1:second-credit-owner");
  Object.assign(window, {
    fixtureCreditMultiplier: (multiplier: number) => {
      fixtureCreditMultiplier = multiplier;
    },
    fixtureCreditBalance: (cents: number | null) => {
      fixtureCreditBalance = cents;
    },
    fixtureCreditAccount: (account: string) => {
      fixtureCreditAccount = account;
    },
  });
}

function UpgradeFixture() {
  const modal = useUpgradeLimitModal({ planId: "builder_monthly" });
  return (
    <main className="flex justify-center p-8">
      <ComputeSpecToggle projectId="fixture-project" />
      <UpgradeLimitModal
        open={modal.open}
        reason={modal.reason}
        detailMessage={modal.detailMessage}
        errorCode={modal.errorCode}
        onClose={() => modal.closeModal()}
        onSelectPlan={(id) => record("choose-pass", id)}
      />
    </main>
  );
}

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
      throw new Error("Unexpected fixture network origin");
    record("fetch", url.pathname);
    if (surface === "upgrade-quote") {
      if (url.pathname === "/api/auth/info")
        return Response.json({ user: { id: "fixture-upgrade-account" } });
      if (url.pathname === "/api/billing/me")
        return Response.json({
          userId: "fixture-upgrade-account",
          detectedCurrency: state === "ngn" ? "NGN" : "USD",
          planName: "Builder",
        });
      if (url.pathname === "/api/projects/fixture-project/sandbox-size") {
        record("size-request", init?.method ?? "GET");
        return Response.json({
          projectId: "fixture-project",
          sandboxSize: "1x4",
          sandboxSizeMode: "session_boost",
          vcpus: 1,
          ramGib: 4,
          diskGb: 100,
          allowedSizes: ["1x4"],
          heavyVmAllowed: false,
          planId: "builder_monthly",
          runway: null,
          billingMode: "included",
        });
      }
    }

    if (surface === "usage-check" && url.pathname === "/api/models") {
      if (fixtureUsageRetryCount > 0) {
        await new Promise<void>((resolve) => {
          Object.assign(window, {
            fixtureReleaseUsage: () => {
              Object.assign(window, { fixtureReleaseUsage: undefined });
              resolve();
            },
          });
        });
      }
      if (!fixtureUsageAvailable && state.includes("transport"))
        return Response.json({ error: "fixture unavailable" }, { status: 503 });
      return Response.json({
        models: [
          {
            id: model.id,
            name: model.label,
            context_window: model.contextWindow,
          },
        ],
        creditGate: fixtureUsageAvailable
          ? null
          : {
              blocked: true,
              kind: state === "offline-usage-hard" ? "paid" : null,
              reason:
                state === "offline-usage-hard"
                  ? "Out of credit"
                  : "Account usage is temporarily unavailable. Retry shortly.",
            },
      });
    }
    if (
      surface === "sidebar-row" &&
      state === "repair-share" &&
      url.pathname.endsWith("/share")
    ) {
      const method = init?.method ?? "GET";
      record("share-request", { path: url.pathname, method });
      if (method === "GET") {
        if (++fixtureShareChecks === 1)
          return Response.json({ error: "fixture failure" }, { status: 503 });
        return Response.json({ shareId: fixtureShareId });
      }
      if (method === "POST") {
        fixtureShareId = "fixture-share";
        return Response.json({ shareId: fixtureShareId });
      }
      if (method === "DELETE") {
        fixtureShareId = null;
        return Response.json({ success: true });
      }
    }

    if (state.startsWith("credit-notice")) {
      if (
        ["credit-notice-usage-retry", "credit-notice-quote-freshness"].includes(
          state,
        ) &&
        url.pathname === "/api/billing/me"
      ) {
        if (fixtureBillingMode === "error")
          return Response.json(
            { error: "fixture unavailable" },
            { status: 503 },
          );
        const used = fixtureBillingMode === "recovered" ? 221 : 123;
        return Response.json({
          userId:
            fixtureBillingMode === "wrongAccount"
              ? "different-account"
              : fixtureAuthAccount,
          detectedCurrency: "USD",
          planName: "Builder",
          plan:
            fixtureBillingMode === "newPlan"
              ? "sprint_monthly"
              : "builder_monthly",
          creditBalanceCents:
            state === "credit-notice-quote-freshness" &&
            fixtureBillingMode !== "initial"
              ? 120
              : 320,
          usageWindows: {
            mode: "rolling",
            fiveHour: { usedCents: used, limitCents: 400 },
            weekly: { usedCents: used, limitCents: 800 },
            monthly: { usedCents: used, limitCents: 1000 },
          },
          sandboxUsage: null,
        });
      }
      if (url.pathname === "/api/billing/me")
        return Response.json({
          userId: fixtureAuthAccount,
          detectedCurrency: "USD",
          planName: "Builder",
          plan: "builder_monthly",
          creditBalanceCents: fixtureCreditBalance ?? 0,
          usageWindows: null,
          sandboxUsage: null,
        });
      if (url.pathname === "/api/auth/info") {
        if (
          state === "credit-notice-usage-retry" &&
          fixtureBillingMode === "recovered"
        )
          await new Promise<void>((resolve) => setTimeout(resolve, 150));
        if (fixtureAuthError)
          return Response.json(
            { error: "fixture auth unavailable" },
            { status: 503 },
          );
        return Response.json({
          user: fixtureAuthAccount ? { id: fixtureAuthAccount } : undefined,
        });
      }
      if (url.pathname === "/api/models") {
        return Response.json({
          modelCreditValues:
            fixtureCreditBalance === null
              ? null
              : {
                  accountId: fixtureCreditAccount,
                  planId: "builder_monthly",
                  creditBalanceCents: fixtureCreditBalance,
                  dealsUpdatedAt: String(fixtureCreditMultiplier),
                  byModel: {
                    "fixture-a": 1,
                    "fixture-b": fixtureCreditMultiplier,
                  },
                },
        });
      }
    }
    if (surface === "chat-notices" && state === "uncertain-readonly-hook") {
      if (
        url.pathname === "/api/sandbox/admission" &&
        (init?.method ?? "GET") === "GET" &&
        url.searchParams.get("sessionId") === "fixture-observation"
      ) {
        record("admission-get");
        const count = calls.filter(([kind]) => kind === "admission-get").length;
        if (count === 1)
          return Response.json({
            admission: {
              queueId: "fixture-admission",
              status: "uncertain",
              position: 0,
            },
          });
        if (count === 2 || count === 3) {
          return new Promise<Response>((resolve) => {
            Object.assign(window, {
              fixtureReleaseObservation: () => {
                Object.assign(window, { fixtureReleaseObservation: undefined });
                resolve(
                  Response.json({
                    admission:
                      count === 2
                        ? {
                            queueId: "fixture-admission",
                            status: ["uncertain"],
                            position: 0,
                          }
                        : null,
                  }),
                );
              },
            });
          });
        }
        return Response.json({ admission: null });
      }
      if (url.pathname === "/api/sandbox/status") {
        record("lifecycle-sync-spy");
        return Response.json({});
      }
    }
    if (
      surface === "chat-notices" &&
      state === "recovery" &&
      url.pathname === "/api/feedback" &&
      init?.method === "POST" &&
      typeof init.body === "string"
    ) {
      record("recovery-feedback-submit", JSON.parse(init.body));
      const first =
        calls.filter(([kind]) => kind === "recovery-feedback-submit").length ===
        1;
      return new Promise<Response>((resolve) => {
        Object.assign(window, {
          releaseFixtureRecoveryFeedback: () =>
            resolve(
              first
                ? Response.json(
                    { error: "Fixture unavailable" },
                    { status: 503 },
                  )
                : Response.json({ success: true }),
            ),
        });
      });
    }
    if (url.pathname.endsWith("/diff/version")) {
      if (state === "loading") return new Promise<Response>(() => {});
      return Response.json({ files: commitFiles });
    }
    if (url.pathname === "/api/settings/preferences")
      return Response.json({ compactionThreshold: 95 });
    return Response.json({});
  },
  { preconnect: noop },
);
const session = {
  id: "fixture-session",
  title: "Fixture",
  branch: "feature/very-long-branch-name",
  cloneUrl: "https://example.invalid/repo.git",
} as WorkspaceReviewTabProps["session"];
const reviewProps: WorkspaceReviewTabProps = {
  session,
  cwd,
  messages,
  hasRepo: true,
  hasExistingPr: false,
  existingPrUrl: null,
  prDeploymentUrl: null,
  buildingDeploymentUrl: null,
  failedDeploymentUrl: null,
  isDeploymentStale: false,
  isDeploymentFailed: false,
  hasUncommittedGitChanges: true,
  supportsRepoCreation: false,
  hasDiff: true,
  canCloseAndArchive: false,
  diffFiles: liveFiles,
  diffRefreshing: false,
  onCreateRepoClick: noop,
  autoCommitEnabled: false,
  autoCreatePrEnabled: false,
  onAutoCommitToggle: noop,
  onAutoCreatePrToggle: noop,
  isTogglingAutoCommit: false,
  isTogglingAutoCreatePr: false,
  refreshDiff: async () => {},
  onMerged: noop,
  onCloseAndArchiveClick: noop,
  hasSandbox: true,
  gitStatus: null,
  gitStatusLoading: false,
  refreshGitStatus: async () => undefined,
  isAgentWorking: false,
  onOpenFile: (path) => record("open", path),
  onMentionInChat: (path) => record("mention", path),
};

function WorkspaceFixture() {
  const { gitPanelOpen, activeWorkspaceTab, selectedVersionNumber } =
    useGitPanel();
  return (
    <div
      style={{
        width,
        maxWidth: "100%",
        margin: "0 auto",
        height: "100dvh",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
      }}
    >
      <div className="px-2 pb-2">
        <ConversationFileSummaryPanel
          changes={{ files: 4, add: 3, del: 2 }}
          files={paths.map((path) => ({
            path: `${cwd}/${path}`,
            added: 1,
            removed: 0,
          }))}
          versionNumber={1}
          cwd={cwd}
        />
      </div>
      {gitPanelOpen && activeWorkspaceTab === "review" ? (
        <div
          className="sable-rail"
          style={{ flex: 1, minHeight: 0 }}
          data-fixture-selected={selectedVersionNumber}
        >
          <WorkspaceReviewTab {...reviewProps} />
        </div>
      ) : null}
    </div>
  );
}

function ExtremeVersionFixture() {
  return (
    <main
      className="sable-rail"
      style={{ width, maxWidth: "100%", height: 240, margin: "0 auto" }}
    >
      <VersionSwitcherDropdown
        versions={[
          {
            versionNumber: 1234,
            files: new Set(Array.from({ length: 1000 }, (_, i) => `file${i}`)),
          },
        ]}
        selectedVersionNumber={1234}
        totalFilesCount={1000}
        onSelect={noop}
        statusSlot={
          <span className="flex min-w-0 flex-1 justify-end">
            <span className="line-clamp-2 min-w-0 text-right text-[11px]">
              Recorded edits · no full diff
            </span>
          </span>
        }
      />
    </main>
  );
}

const router = {
  bfcacheId: "fixture-route",
  push: noop,
  replace: noop,
  refresh: noop,
  back: noop,
  forward: noop,
  prefetch: noop,
};
const root = document.querySelector("#root");
if (!root) throw new Error("Missing fixture root");
const ManagedFixture =
  surface === "review" || surface === "automation"
    ? installManagedFixture(state, record)
    : null;
const RemainingFixture =
  surface === "workspace-extra"
    ? installWorkspaceRemainingFixture(state, width, reviewProps, record)
    : null;
const FileTreeFixture =
  surface === "file-tree" ? installFileTreeFixture(state) : null;
const PublicFixture =
  surface === "public-ui" ? installPublicFixture(state, record) : null;
function ReadingLayoutFixture() {
  const before = state.startsWith("before");
  const messages: WebAgentUIMessage[] = [
    {
      id: "user",
      role: "user",
      parts: [
        {
          type: "file",
          mediaType: "image/png",
          url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/WcwAAAAASUVORK5CYII=",
          filename: "fixture.png",
        },
        { type: "text", text: "Please check the project." },
      ],
    },
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "text",
          text: Array.from(
            { length: 28 },
            (_, i) =>
              "Reviewed workspace sample " +
              i +
              ". This synthetic paragraph exercises actual message flow with a long reading line. " +
              "longword".repeat(30),
          ).join("\n\n"),
        },
      ],
    },
    {
      id: "user2",
      role: "user",
      parts: [{ type: "text", text: "Can you show the result?" }],
    },
    {
      id: "assistant2",
      role: "assistant",
      parts: [{ type: "text", text: "Here is the verified workspace result." }],
    },
  ];
  const side = state.includes("sidebar") || state.includes("split") ? 288 : 0;
  const workspace = state.includes("split") ? 400 : 0;
  return (
    <div style={{ display: "flex", height: "100dvh" }}>
      <aside style={{ flex: "0 0 " + side + "px" }} />
      <div
        className={
          (before || workspace > 0 ? "" : "entry-chat-reading ") +
          "flex min-w-0 flex-1 flex-col overflow-hidden"
        }
      >
        <header style={{ height: 44 }}>Synthetic conversation</header>
        <div className="relative flex-1 overflow-hidden">
          <div
            id="fixture-scroll"
            className="entry-chat-reading-scroll h-full overflow-y-auto"
          >
            <div
              id="fixture-transcript"
              className="entry-chat-reading-column mx-auto max-w-4xl overflow-hidden px-4 py-8"
            >
              <OpenFileProvider onOpenFile={noop}>
                <ChatMessageFeed
                  messages={messages}
                  isStreaming={false}
                  modelOptions={[model]}
                  agentName="Entry"
                  onCopyUserMessage={noop}
                  onCopyAssistantMessage={noop}
                />
              </OpenFileProvider>
            </div>
          </div>
        </div>
        <div className="entry-chat-reading-input px-3 pt-2 pb-2 sm:px-4 sm:pb-6">
          <div
            id="fixture-composer"
            className="entry-chat-reading-composer mx-auto max-w-4xl space-y-2"
          >
            <ComposerFixture />
          </div>
        </div>
      </div>
      <aside style={{ flex: "0 0 " + workspace + "px" }} />
    </div>
  );
}
createRoot(root).render(
  surface === "reading-layout" ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <ReadingLayoutFixture />
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : FileTreeFixture ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <FileTreeFixture />
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : PublicFixture ? (
    <PublicFixture />
  ) : RemainingFixture ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <GitPanelProvider>
            <ReviewProvider sessionId="fixture-session">
              <RemainingFixture />
            </ReviewProvider>
          </GitPanelProvider>
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : surface === "upgrade-quote" ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <UpgradeFixture />
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : surface === "usage-check" ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <UsageCheckFixture />
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : surface === "chat-notices" ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          {state === "uncertain-readonly-hook" ? (
            <AdmissionReadOnlyFixture width={width} record={record} />
          ) : (
            <ChatNoticesFixture state={state} width={width} record={record} />
          )}
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : surface === "transcript" || surface === "sidebar-row" ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <TranscriptFixture
            surface={surface}
            state={state}
            width={width}
            record={record}
          />
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : ManagedFixture ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <ManagedFixture surface={surface} />
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : surface === "context-switch" || surface === "credit-notice" ? (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <ComposerFixture />
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ) : surface === "composer" ? (
    <ComposerFixture />
  ) : (
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/fixture">
        <Providers>
          <GitPanelProvider>
            <ReviewProvider sessionId="fixture-session">
              {surface === "extreme" ? (
                <ExtremeVersionFixture />
              ) : (
                <WorkspaceFixture />
              )}
            </ReviewProvider>
          </GitPanelProvider>
        </Providers>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>
  ),
);
