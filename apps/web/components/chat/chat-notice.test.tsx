import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChatComposerGateNotice,
  ChatReconnectNotice,
  ChatTransportNotice,
} from "./chat-runtime-notices";
import { ChatNotice } from "./chat-notice";
import { TurnStopNoticeRow } from "./turn-stop-notice";
import { resolveTurnStopNotice } from "./sable-turn-grouping";
import { SableTurnView } from "./sable-turn-view";
import { SandboxAdmissionNotice } from "@/components/sandbox/sandbox-admission-notice";
import { SandboxCreateErrorBanner } from "@/app/sessions/[sessionId]/chats/[chatId]/sandbox-create-error-banner";

import {
  PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  PROVISIONING_STATE_UNKNOWN_NOTICE,
  RETAINED_LEGACY_WORKSPACE_NOTICE,
} from "@/lib/sandbox/provisioning-blockers";

const noop = () => {};
const checkNeutral = (html: string) => {
  expect(html).not.toMatch(
    /text-(?:red|destructive)|bg-(?:red|destructive)|border-(?:red|destructive)/,
  );
};

describe("compact chat notice presentation", () => {
  test("limit shows only a quiet status row with a manual usage link", () => {
    const notice = resolveTurnStopNotice({ windowExhausted: true }, false)!;
    const html = renderToStaticMarkup(
      <TurnStopNoticeRow notice={notice} showAction />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain("Usage limit reached");
    expect(html).toContain('href="/settings/usage"');
    checkNeutral(html);
  });

  test("unverified model usage remains an explicit compact billing uncertainty without replay or upsell", () => {
    const exact =
      "The model’s complete usage cost could not be verified. Saved progress is available; any recorded cost is a lower bound.";
    const notice = resolveTurnStopNotice(
      { turnError: exact, usageCostUnverified: true },
      false,
    )!;
    expect(notice).toEqual({
      text: "Usage cost unverified",
      detail: "Progress saved. Any recorded cost is a lower bound.",
      isHardError: true,
    });
    const html = renderToStaticMarkup(
      <TurnStopNoticeRow notice={notice} showAction />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Usage cost unverified");
    expect(html).toContain("Any recorded cost is a lower bound.");
    expect(html).not.toContain(exact);
    expect(html).not.toContain("Retry");
    expect(html).not.toContain("/settings/");
    checkNeutral(html);
    expect(
      resolveTurnStopNotice(
        { turnError: exact, usageCostUnverified: true },
        true,
      ),
    ).toBeNull();
    expect(resolveTurnStopNotice({ turnError: exact }, false)?.text).toBe(
      exact,
    );
    for (const showStopNoticeAction of [true, false]) {
      const transcript = renderToStaticMarkup(
        <SableTurnView
          message={{
            id: "fixture-usage-uncertainty",
            role: "assistant",
            parts: [
              { type: "text", text: "Existing model progress is preserved." },
              { type: "text", text: exact },
            ],
            metadata: { turnError: exact, usageCostUnverified: true },
          }}
          isStreaming={false}
          durationMs={null}
          startedAt={null}
          renderTextChunk={(chunk) => chunk.part.text}
          renderShowChunk={() => null}
          renderWorkItem={() => null}
          showStopNoticeAction={showStopNoticeAction}
        />,
      );
      expect(transcript).toContain("Existing model progress is preserved.");
      expect(transcript).toContain(exact); // Ordinary matching prose remains.
      expect(transcript).toContain("Usage cost unverified");
      expect(transcript).not.toContain("/settings/");
      checkNeutral(transcript);
    }
  });

  test("read-only notice keeps the factual stop without account links", () => {
    const notice = resolveTurnStopNotice({ windowExhausted: true }, false)!;
    const html = renderToStaticMarkup(
      <TurnStopNoticeRow notice={notice} showAction={false} />,
    );
    expect(html).toContain("Usage limit reached");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("/settings/");
  });
  test("direct shared transcript defaults to no account action; writable host opts in", () => {
    const props = {
      message: {
        id: "fixture-shared",
        role: "assistant" as const,
        parts: [],
        metadata: { windowExhausted: true },
      },
      isStreaming: false,
      durationMs: null,
      startedAt: null,
      renderTextChunk: () => null,
      renderShowChunk: () => null,
      renderWorkItem: () => null,
    };
    const shared = renderToStaticMarkup(<SableTurnView {...props} />);
    expect(shared).toContain("Usage limit reached");
    expect(shared).not.toContain("/settings/");
    const owned = renderToStaticMarkup(
      <SableTurnView {...props} showStopNoticeAction />,
    );
    expect(owned).toContain('href="/settings/usage"');
  });

  test("transport failure shows friendly error and explicit retry, never provider details", () => {
    const html = renderToStaticMarkup(
      <ChatTransportNotice
        error={new Error("Provider HTTP 503 fixture-internal")}
        onRetry={noop}
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).not.toContain("fixture-internal");
    expect(html).toContain("Retry");
    checkNeutral(html);
    const stopped = renderToStaticMarkup(
      <ChatTransportNotice error={new Error("Stopped.")} onRetry={noop} />,
    );
    expect(stopped).toContain('role="status"');
    expect(stopped).not.toContain("Retry");
  });

  test("untyped quota, credit and usage statuses cannot offer upsell or blind retry", () => {
    for (const message of [
      "Model quota reached. Switch models or try again later.",
      "You're out of credits. Add credits in Settings > Billing.",
      "You've reached your usage limit.",
      "Model unavailable. Pick another model and resend.",
      "Message refused by model policy. Reword or switch models.",
    ]) {
      const html = renderToStaticMarkup(
        <ChatTransportNotice error={new Error(message)} onRetry={noop} />,
      );
      expect(html).toContain('role="status"');
      expect(html).not.toContain(">Retry<");
      expect(html).not.toContain("/settings/");
      expect(html).not.toContain("Add credits in Settings");
      checkNeutral(html);
    }
    const network = renderToStaticMarkup(
      <ChatTransportNotice
        error={new Error("Connection lost. Try again.")}
        onRetry={noop}
      />,
    );
    expect(network).toContain('role="alert"');
    expect(network).toContain("Retry");
  });

  test("composer gates keep only actions supplied by their existing authority", () => {
    const html = renderToStaticMarkup(
      <ChatComposerGateNotice
        reason="Temporarily unavailable"
        onRetry={async () => {}}
      />,
    );
    expect(html).toContain("Retry status");
    expect(html).not.toContain("View options");
    checkNeutral(html);
    const options = renderToStaticMarkup(
      <ChatComposerGateNotice
        reason="Model requires a paid plan"
        onViewOptions={noop}
        onSwitchToFreeModel={noop}
      />,
    );
    expect(options).toContain("View options");
    expect(options).toContain("Use free model");
    expect(options).not.toContain("Retry status");
    checkNeutral(options);
  });

  test("idle reservation is only a passive label; queue and uncertainty remain explicit", () => {
    const common = {
      workerStartFailed: false,
      statusError: null,
      cancelError: null,
      cancelling: false,
      onRetry: noop,
      onCancel: noop,
    };
    const reserved = renderToStaticMarkup(
      <SandboxAdmissionNotice
        {...common}
        admission={{ queueId: "fixture", status: "reserved", position: 0 }}
      />,
    );
    expect(reserved).toContain("Starting workspace");
    expect(reserved).not.toContain("Capacity is reserved");
    expect(reserved).not.toContain("rounded-md border");
    const queued = renderToStaticMarkup(
      <SandboxAdmissionNotice
        {...common}
        admission={{ queueId: "fixture", status: "waiting", position: 2 }}
      />,
    );
    expect(queued).toContain("Workspace queue");
    expect(queued).toContain("Position 2");
    expect(queued).toContain("basis-24");
    expect(queued).toContain("Cancel");
    expect(queued).toContain("Retry request");
    expect(queued).not.toContain("Upgrade");
    const uncertain = renderToStaticMarkup(
      <SandboxAdmissionNotice
        {...common}
        admission={{ queueId: "fixture", status: "uncertain", position: 0 }}
      />,
    );
    expect(uncertain).toContain("Workspace needs verification");
    expect(uncertain).not.toContain("Retry request");
    expect(uncertain).not.toContain("Check status");
    const checkable = renderToStaticMarkup(
      <SandboxAdmissionNotice
        {...common}
        admission={{ queueId: "fixture", status: "uncertain", position: 0 }}
        onObserveUncertainStatus={async () => null}
      />,
    );
    expect(checkable).toContain("Check status");
    expect(checkable).toContain("No replacement until verified.");
    expect(checkable).toContain("basis-24");
    expect(checkable).not.toContain("Retry request");
    expect(checkable).not.toContain("Cancel");
    expect(checkable).not.toContain("Starting workspace");
    checkNeutral(queued + uncertain + reserved + checkable);
  });

  test("stale workspace admission never announces current start or queue position", () => {
    for (const status of ["reserved", "waiting", "uncertain"] as const) {
      const html = renderToStaticMarkup(
        <SandboxAdmissionNotice
          admission={{ queueId: "fixture", status, position: 2 }}
          workerStartFailed={status === "waiting"}
          statusError="Workspace queue status could not be refreshed."
          cancelError={null}
          cancelling={false}
          onCancel={noop}
          onRetry={noop}
          onCheckStatus={async () => {}}
          onObserveUncertainStatus={async () => null}
        />,
      );
      expect(html).toContain(
        status === "uncertain"
          ? "Workspace needs verification"
          : "Workspace status unavailable",
      );
      expect(html).toContain("Refresh status");
      expect(html).not.toContain("Starting workspace");
      expect(html).not.toContain("Position 2");
      expect(html).not.toContain("basis-24");
      expect(html).not.toContain("Retry request");
      expect(html).not.toContain("animate-spin");
      expect(html.includes(">Cancel<")).toBe(status === "waiting");
      checkNeutral(html);
    }
  });

  test("claim notice stays neutral and billing action stays explicit", () => {
    const html = renderToStaticMarkup(
      <SandboxCreateErrorBanner
        error={{
          message: "Existing allocation needs verification",
          workspaceStatus: "WORKSPACE_RECOVERY_REQUIRED",
        }}
        onDismiss={noop}
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).not.toContain("View options");
    expect(html).toContain("Dismiss workspace notice");
    checkNeutral(html);
    const capped = renderToStaticMarkup(
      <SandboxCreateErrorBanner
        error={{
          message: "Credit balance exhausted",
          code: "PLAN_BALANCE_EXHAUSTED",
        }}
        onDismiss={noop}
        onViewOptions={noop}
      />,
    );
    expect(capped).toContain("View options");
    checkNeutral(capped);
  });

  test("only exact support-required states offer a manual report, never recovery or allocation", () => {
    for (const [turnError, reportKind] of [
      [PROVISIONING_RECOVERY_REQUIRED_NOTICE, "setup-ended"],
      [RETAINED_LEGACY_WORKSPACE_NOTICE, "retired-provider"],
    ] as const) {
      const notice = resolveTurnStopNotice(
        { turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED", turnError },
        false,
      )!;
      expect(notice.action).toBe("report");
      expect(notice.reportKind).toBe(reportKind);
      const own = renderToStaticMarkup(
        <TurnStopNoticeRow notice={notice} showAction />,
      );
      const shared = renderToStaticMarkup(
        <TurnStopNoticeRow notice={notice} />,
      );
      const banner = renderToStaticMarkup(
        <SandboxCreateErrorBanner
          error={{
            message: turnError,
            workspaceStatus: "WORKSPACE_RECOVERY_REQUIRED",
          }}
          onDismiss={noop}
        />,
      );
      for (const html of [own, banner]) {
        expect(html).toContain("Report issue");
        expect(html).not.toContain("Retry request");
        expect(html).not.toContain("Send feedback");
        expect(html).not.toContain("Files saved");
        checkNeutral(html);
      }
      expect(shared).not.toContain("Report issue");
      expect(shared).not.toContain("Send feedback");
    }
    for (const turnError of [
      PROVISIONING_STATE_UNKNOWN_NOTICE,
      "Unverified failure",
      `${PROVISIONING_RECOVERY_REQUIRED_NOTICE} extra`,
    ]) {
      const notice = resolveTurnStopNotice(
        { turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED", turnError },
        false,
      )!;
      expect(notice.action).toBeUndefined();
      expect(notice.reportKind).toBeUndefined();
      expect(
        renderToStaticMarkup(<TurnStopNoticeRow notice={notice} showAction />),
      ).not.toContain("Report issue");
    }
  });

  test("workspace failures never print arbitrary raw provider errors", () => {
    const html = renderToStaticMarkup(
      <SandboxCreateErrorBanner
        error={{ message: "fixture-internal PROVIDER_KEY missing" }}
        onDismiss={noop}
      />,
    );
    expect(html).toContain("Workspace could not start");
    expect(html).not.toContain("fixture-internal");
    expect(html).not.toContain("PROVIDER_KEY");
    expect(html).not.toContain("View options");
    checkNeutral(html);
  });
  test("reconnect and recoverable message action failures never use red surfaces", () => {
    const reconnect = renderToStaticMarkup(<ChatReconnectNotice />);
    expect(reconnect).toContain("Reconnecting to live stream");
    expect(reconnect).toContain('role="status"');
    const failure = renderToStaticMarkup(
      <ChatNotice
        title="Message could not be deleted"
        kind="error"
        onDismiss={noop}
      />,
    );
    expect(failure).toContain('role="alert"');
    expect(failure).toContain("Dismiss notice");
    checkNeutral(reconnect + failure);
  });
});
