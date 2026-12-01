"use client";

import { ExternalLink, Loader2, Wrench } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { AdminChatTranscriptMessageRow } from "@/lib/db/admin-user-deep-telemetry";
import { formatUsd } from "@/lib/format-usd";

function formatCount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function AdminChatTranscriptDialog({
  chatId,
  chatTitle,
  open,
  onOpenChange,
}: {
  chatId: string | null;
  chatTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [messages, setMessages] = useState<AdminChatTranscriptMessageRow[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open || !chatId) return;
    let cancelled = false;
    setLoading(true);
    fetch(`/api/admin/chats/${encodeURIComponent(chatId)}/transcript`, {
      cache: "no-store",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { messages?: AdminChatTranscriptMessageRow[] } | null) => {
        if (!cancelled) {
          setMessages(json?.messages ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) setMessages([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, chatId]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[82vh] max-w-3xl flex-col overflow-hidden">
        <DialogHeader className="shrink-0 border-b border-border pb-3">
          <div className="flex items-center justify-between gap-2 pr-6">
            <DialogTitle className="truncate text-base font-medium">
              {chatTitle || "Chat transcript"}
            </DialogTitle>
            {chatId ? (
              <Link
                href={`/chats/${chatId}`}
                target="_blank"
                className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                Open chat
                <ExternalLink className="size-3" strokeWidth={1.5} />
              </Link>
            ) : null}
          </div>
          <DialogDescription className="font-mono text-xs">
            {chatId ?? ""} · {formatCount(messages.length)} messages
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 space-y-3 overflow-y-auto py-3 pr-1">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" strokeWidth={1.5} />
              Loading transcript
            </div>
          ) : messages.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              No messages persisted for this chat
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`rounded-xl border p-3.5 text-xs ${
                  msg.role === "user"
                    ? "border-border bg-muted/30"
                    : "border-border/70 bg-card"
                }`}
              >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge
                      variant={msg.role === "user" ? "secondary" : "outline"}
                      className="text-xs font-normal capitalize"
                    >
                      {msg.role}
                    </Badge>
                    {msg.modelId ? (
                      <span className="font-mono text-muted-foreground">
                        {msg.modelId}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums text-muted-foreground">
                    {msg.inputTokens + msg.outputTokens > 0 ? (
                      <span>
                        {formatCount(msg.inputTokens + msg.outputTokens)} tok
                      </span>
                    ) : null}
                    {msg.costUsd ? (
                      <span className="text-foreground">
                        {formatUsd(msg.costUsd)}
                      </span>
                    ) : null}
                    <span>{formatDateTime(msg.createdAt)}</span>
                  </div>
                </div>

                {msg.textPreview ? (
                  <p className="whitespace-pre-wrap leading-relaxed text-foreground">
                    {msg.textPreview.length > 1200
                      ? `${msg.textPreview.slice(0, 1200)}…`
                      : msg.textPreview}
                  </p>
                ) : null}

                {msg.toolCalls.length > 0 ? (
                  <div className="mt-2.5 space-y-1.5 border-t border-border/60 pt-2.5">
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <Wrench className="size-3" strokeWidth={1.5} />
                      <span>
                        {formatCount(msg.toolCalls.length)} tool call
                        {msg.toolCalls.length === 1 ? "" : "s"}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {msg.toolCalls.slice(0, 12).map((tc, idx) => (
                        <details
                          key={`${tc.toolCallId}-${idx}`}
                          className="rounded-lg border border-border/70 bg-muted/20 px-2.5 py-1.5"
                        >
                          <summary className="flex cursor-pointer items-center justify-between gap-2 font-mono text-xs">
                            <span className="font-medium text-foreground">
                              {tc.toolName}
                            </span>
                            <span
                              className={
                                tc.state === "output-error"
                                  ? "text-destructive"
                                  : "text-muted-foreground"
                              }
                            >
                              {tc.state}
                            </span>
                          </summary>
                          <div className="mt-2 space-y-1.5 font-mono text-[11px] text-muted-foreground">
                            {tc.inputPreview ? (
                              <div>
                                <span className="text-foreground">Input: </span>
                                <span className="break-all">
                                  {tc.inputPreview}
                                </span>
                              </div>
                            ) : null}
                            {tc.outputPreview ? (
                              <div>
                                <span className="text-foreground">
                                  Output:{" "}
                                </span>
                                <span className="break-all">
                                  {tc.outputPreview}
                                </span>
                              </div>
                            ) : null}
                          </div>
                        </details>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
