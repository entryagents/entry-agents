import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";
import { ChatComposer } from "./chat-composer";

const noop = () => {};
const defaultProps: ComponentProps<typeof ChatComposer> = {
  isArchived: false,
  isChatInFlight: false,
  hasPendingResponse: false,
  composerGate: null,
  modelId: "test-model",
  reasoningEffort: null,
  modelOptions: [
    {
      id: "test-model",
      label: "Long model name for narrow split panels",
      shortLabel: "Long model name for narrow split panels",
      provider: "anthropic",
    },
  ],
  modelOptionsLoading: false,
  isFreeTierLocked: false,
  freePlanModelId: null,
  freeTierAllowedModelIds: [],
  onModelChange: noop,
  onReasoningEffortChange: noop,
  onUpgradeRequired: noop,
  permissionMode: "ask",
  isTogglingPermissionMode: false,
  onPermissionModeChange: noop,
  files: [],
  filesLoading: false,
  skills: [],
  skillsLoading: false,
  pendingQuestions: [],
  hasPendingQuestion: false,
  onSubmitQuestionAnswers: noop,
  onCancelQuestion: noop,
  queuedCount: 0,
  inboxUnreadCount: 0,
  isSendingInbox: false,
  onSubmitMessage: () => true,
  onEnqueueMessage: () => true,
  onSendInboxMessage: async () => true,
  onStopStream: noop,
};

describe("composer responsive interaction layout", () => {
  test("exposes attachment, model, context and send directly in stable control groups", () => {
    const html = renderToStaticMarkup(
      <ChatComposer
        {...defaultProps}
        contextUsageSlot={
          <button type="button" aria-label="Context 95% used">
            95%
          </button>
        }
      />,
    );
    expect(html).toContain('class="composer-controls"');
    expect(html).toContain('class="composer-model-controls"');
    expect(html).toContain('class="composer-action-controls"');
    expect(html).toContain('aria-label="Attach files"');
    expect(html).toContain('data-composer-model=""');
    expect(html).toContain('data-composer-permission=""');
    expect(html).toContain('data-composer-permission-label=""');
    expect(html).toContain('aria-label="Permissions: Ask"');
    expect(html).toContain(
      'aria-label="Change model: Long model name for narrow split panels"',
    );
    expect(html).toContain('aria-label="Context 95% used"');
    expect(html).toContain('aria-label="Send message"');
  });

  test("busy draft retains separate queue and inbox actions, with the selected model named", () => {
    const html = renderToStaticMarkup(
      <ChatComposer
        {...defaultProps}
        isChatInFlight
        hasPendingResponse
        initialDraftText="Continue with the next task"
        queuedCount={5}
        inboxUnreadCount={2}
        permissionMode="fullAccess"
      />,
    );
    expect(html).toContain('aria-label="Queue message"');
    expect(html).toContain('aria-label="Send to agent inbox"');
    expect(html).toContain('aria-label="Permissions: Full access"');
    expect(html).toContain(
      'aria-label="Change model: Long model name for narrow split panels"',
    );
  });

  test("busy composer identifies the stop action", () => {
    const html = renderToStaticMarkup(
      <ChatComposer {...defaultProps} isChatInFlight hasPendingResponse />,
    );
    expect(html).toContain('aria-label="Stop response"');
  });

  test("gated composer remains legible but inert, without blurring the saved draft", () => {
    const html = renderToStaticMarkup(
      <ChatComposer
        {...defaultProps}
        composerGate={{ reason: "Usage window reached" }}
        initialDraftText="draft remains legible"
      />,
    );
    expect(html).toContain("inert");
    expect(html).toContain("draft remains legible");
    expect(html).not.toContain("blur-[4px]");
    expect(html).not.toContain("blur-[2px]");
  });
  test("unverified billing is a send-only gate; editable draft, model selector and Stop stay available", () => {
    const gate = { reason: "Usage check unavailable", transient: true };
    const idle = renderToStaticMarkup(
      <ChatComposer
        {...defaultProps}
        composerGate={gate}
        initialDraftText="Keep this draft"
      />,
    );
    expect(idle).not.toContain("inert");
    expect(idle).not.toContain('placeholder="Usage check unavailable"');
    expect(idle).toContain("Keep this draft");
    expect(idle).toMatch(/<button[^>]*aria-label="Send message"[^>]*disabled/);
    const active = renderToStaticMarkup(
      <ChatComposer
        {...defaultProps}
        composerGate={gate}
        isChatInFlight
        hasPendingResponse
        initialDraftText="Keep this draft"
      />,
    );
    expect(active).not.toContain("inert");
    expect(active).toContain('aria-label="Stop response"');
    expect(active).not.toContain('aria-label="Queue message"');
    expect(active).not.toContain('aria-label="Send to agent inbox"');
  });
});
