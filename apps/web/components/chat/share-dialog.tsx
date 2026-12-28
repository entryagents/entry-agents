"use client";

import { Check, Copy, Link2, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function ShareDialog({
  sessionId,
  chatId,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  sessionId: string;
  chatId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [shareId, setShareId] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baseUrl, setBaseUrl] = useState<string | null>(
    process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL}`
      : null,
  );

  useEffect(() => {
    if (!baseUrl) {
      setBaseUrl(window.location.origin);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount
  }, []);

  const shareUrl = shareId && baseUrl ? `${baseUrl}/shared/${shareId}` : null;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setStatus("loading");
    setShareId(null);
    setCopied(false);
    setError(null);

    const loadShareId = async () => {
      try {
        const res = await fetch(
          `/api/sessions/${sessionId}/chats/${chatId}/share`,
          { signal: controller.signal, cache: "no-store" },
        );
        if (!res.ok) throw new Error("Share lookup failed");
        const data = (await res.json()) as { shareId: string | null };
        if (data.shareId !== null && typeof data.shareId !== "string")
          throw new Error("Invalid share status");
        if (controller.signal.aborted) return;
        setShareId(data.shareId);
        setStatus("ready");
      } catch {
        if (!controller.signal.aborted) setStatus("error");
      }
    };

    void loadShareId();

    return () => {
      controller.abort();
    };
  }, [sessionId, chatId, open, lookupAttempt]);

  async function enableSharing() {
    if (status !== "ready" || isLoading) return;
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/chats/${chatId}/share`,
        {
          method: "POST",
        },
      );
      if (!res.ok) {
        setError("Failed to enable sharing");
        return;
      }
      const data = (await res.json()) as { shareId: string };
      if (!data.shareId || typeof data.shareId !== "string")
        throw new Error("Invalid share link");
      setShareId(data.shareId);
    } catch {
      setError("Failed to enable sharing");
    } finally {
      setIsLoading(false);
    }
  }

  async function disableSharing() {
    if (status !== "ready" || isLoading) return;
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/sessions/${sessionId}/chats/${chatId}/share`,
        {
          method: "DELETE",
        },
      );
      if (!res.ok) {
        setError("Failed to disable sharing");
        return;
      }
      setShareId(null);
      setCopied(false);
    } catch {
      setError("Failed to disable sharing");
    } finally {
      setIsLoading(false);
    }
  }

  function copyLink() {
    if (!shareUrl || !navigator.clipboard) {
      setError("Couldn’t copy link. Try again.");
      return;
    }
    navigator.clipboard
      .writeText(shareUrl)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => setError("Couldn't copy link. Try again."));
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Share chat</DialogTitle>
          <DialogDescription>
            Anyone with the link can view this chat in read-only mode.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="status" className="text-sm text-muted-foreground">
            {error}
          </p>
        ) : null}
        {status === "loading" ? (
          <p role="status" className="text-sm text-muted-foreground">
            Checking link…
          </p>
        ) : status === "error" ? (
          <>
            <p role="status" className="text-sm text-muted-foreground">
              Couldn&apos;t check the share link.
            </p>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setLookupAttempt((n) => n + 1)}
              >
                Retry
              </Button>
            </DialogFooter>
          </>
        ) : shareId ? (
          <>
            <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
              <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-md border bg-muted px-3 py-2 text-sm">
                <Link2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{shareUrl}</span>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={copyLink}
                className="w-full sm:w-auto sm:shrink-0"
              >
                {copied ? (
                  <>
                    <Check className="mr-2 h-4 w-4" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="mr-2 h-4 w-4" />
                    Copy link
                  </>
                )}
              </Button>
            </div>
            <DialogFooter className="sm:justify-between">
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => void disableSharing()}
                disabled={isLoading}
              >
                {isLoading ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : null}
                Revoke link
              </Button>
              <DialogClose asChild>
                <Button variant="outline" size="sm">
                  Close
                </Button>
              </DialogClose>
            </DialogFooter>
          </>
        ) : (
          <DialogFooter>
            <Button
              onClick={() => void enableSharing()}
              disabled={isLoading}
              className="w-full"
            >
              {isLoading ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Link2 className="mr-2 h-4 w-4" />
              )}
              Create share link
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
