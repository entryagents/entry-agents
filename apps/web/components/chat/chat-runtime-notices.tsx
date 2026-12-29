"use client";

import { Info, Loader2, Lock, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { toFriendlyChatErrorText } from "@/lib/chat/friendly-error";
import { ChatNotice, chatNoticeActionClass } from "./chat-notice";
import {
  canRetryTransportNotice,
  compactUntypedChatNotice,
  expectedChatNoticeCategory,
} from "./chat-notice-policy";

export function ChatTransportNotice({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  const text = toFriendlyChatErrorText(error);
  const expected = expectedChatNoticeCategory(text);
  return (
    <ChatNotice
      title={compactUntypedChatNotice(text).replace(/\. Try again\.$/, ".")}
      kind={expected ? "status" : "error"}
      action={
        canRetryTransportNotice(expected) ? (
          <button
            type="button"
            className={chatNoticeActionClass}
            onClick={onRetry}
          >
            <RefreshCw className="mr-1 size-3" aria-hidden="true" />
            Retry
          </button>
        ) : undefined
      }
    />
  );
}

export function ChatReconnectNotice() {
  return (
    <ChatNotice
      icon={Loader2}
      iconClassName="animate-spin"
      title="Reconnecting to live stream"
    />
  );
}

export function ChatComposerGateNotice({
  reason,
  transient = false,
  onRetry,
  onViewOptions,
  onSwitchToFreeModel,
}: {
  reason: string | null;
  transient?: boolean;
  onRetry?: () => Promise<unknown>;
  onViewOptions?: () => void;
  onSwitchToFreeModel?: () => void;
}) {
  const checkingRef = useRef(false);
  const [checking, setChecking] = useState(false);
  const retry = async () => {
    if (!onRetry || checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      await onRetry();
    } catch {
      // Keep the existing gate. Only a verified status response can clear it.
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };
  return (
    <ChatNotice
      inline
      className={transient ? "py-1" : undefined}
      icon={transient ? Info : Lock}
      title={reason || "Chat is temporarily unavailable."}
      action={
        onRetry || onViewOptions || onSwitchToFreeModel ? (
          <>
            {onRetry && (
              <button
                type="button"
                onClick={() => void retry()}
                aria-disabled={checking}
                aria-busy={checking}
                className={cn(
                  chatNoticeActionClass,
                  transient && "min-h-7",
                  checking && "pointer-events-none opacity-50",
                )}
              >
                {checking ? "Checking…" : transient ? "Retry" : "Retry status"}
              </button>
            )}
            {onViewOptions && (
              <button
                type="button"
                onClick={onViewOptions}
                className={chatNoticeActionClass}
              >
                View options
              </button>
            )}
            {onSwitchToFreeModel && (
              <button
                type="button"
                onClick={onSwitchToFreeModel}
                className={chatNoticeActionClass}
              >
                Use free model
              </button>
            )}
          </>
        ) : undefined
      }
    />
  );
}
