"use client";

import { useRef, useState } from "react";
import { FeedbackDialog } from "@/components/feedback-dialog";
import { chatNoticeActionClass } from "./chat-notice";
import {
  getWorkspaceRecoveryReportPreset,
  safeWorkspaceRecoveryChatPath,
  type WorkspaceRecoveryReportKind,
} from "./workspace-recovery-policy";

/** Opens the existing report form only on an explicit click. This is not a
 * recovery, allocation, retry or backup operation; it sends nothing unless
 * the user separately submits the form. */
export function WorkspaceRecoveryReportAction({
  kind,
}: {
  kind: WorkspaceRecoveryReportKind;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState(false);
  const [open, setOpen] = useState(false);
  const [reportPath, setReportPath] = useState<string | undefined>();
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={chatNoticeActionClass}
        onClick={() => {
          // Read only the current path on explicit click, from the already
          // owner-gated host. No origin, query string, hash or private data.
          setReportPath(
            safeWorkspaceRecoveryChatPath(window.location.pathname),
          );
          setOpened(true);
          setOpen(true);
        }}
      >
        Report issue
      </button>
      {opened && (
        <FeedbackDialog
          key={reportPath ?? "unknown-chat"}
          open={open}
          preset={getWorkspaceRecoveryReportPreset(kind, reportPath)}
          onOpenChange={setOpen}
          onCloseAutoFocus={(event) => {
            if (trigger.current?.isConnected) {
              event.preventDefault();
              trigger.current.focus();
            }
          }}
        />
      )}
    </>
  );
}
