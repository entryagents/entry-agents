"use client";

import { PauseCircle } from "lucide-react";
import Link from "next/link";
import { ChatNotice, chatNoticeActionClass } from "./chat-notice";
import type { TurnStopNotice } from "./sable-turn-grouping";
import { WorkspaceRecoveryReportAction } from "./workspace-recovery-notice";

export function TurnStopNoticeRow({
  notice,
  showAction = false,
}: {
  notice: TurnStopNotice;
  showAction?: boolean;
}) {
  return (
    <ChatNotice
      className="mt-2"
      title={notice.text}
      detail={notice.detail}
      kind={notice.isHardError ? "error" : "status"}
      icon={notice.isHardError ? undefined : PauseCircle}
      action={
        showAction && notice.action === "report" && notice.reportKind ? (
          <WorkspaceRecoveryReportAction
            key={notice.reportKind}
            kind={notice.reportKind}
          />
        ) : showAction &&
          (notice.action === "usage" || notice.action === "billing") ? (
          <Link
            href={
              notice.action === "usage"
                ? "/settings/usage"
                : "/settings/billing"
            }
            className={chatNoticeActionClass}
          >
            {notice.action === "usage" ? "View usage" : "View options"}
          </Link>
        ) : undefined
      }
    />
  );
}
