"use client";

import { PauseCircle } from "lucide-react";
import Link from "next/link";
import { ChatNotice, chatNoticeActionClass } from "./chat-notice";
import type { TurnStopNotice } from "./sable-turn-grouping";

export function TurnStopNoticeRow({ notice }: { notice: TurnStopNotice }) {
  return (
    <ChatNotice
      className="mt-2"
      title={notice.text}
      detail={notice.detail}
      kind={notice.isHardError ? "error" : "status"}
      icon={notice.isHardError ? undefined : PauseCircle}
      action={
        notice.action ? (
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
