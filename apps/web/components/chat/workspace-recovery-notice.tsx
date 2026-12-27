"use client";

import { useRef, useState } from "react";
import { FeedbackDialog } from "@/components/feedback-dialog";
import { chatNoticeActionClass } from "./chat-notice";
import {
  getWorkspaceRecoveryReportPreset,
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
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={chatNoticeActionClass}
        onClick={() => {
          setOpened(true);
          setOpen(true);
        }}
      >
        Report issue
      </button>
      {opened && (
        <FeedbackDialog
          open={open}
          preset={getWorkspaceRecoveryReportPreset(kind)}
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
