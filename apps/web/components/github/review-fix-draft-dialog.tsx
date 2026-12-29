"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  reviewFixDraftHref,
  reviewFixQuery,
  type ReviewFixDraft,
  type ReviewFixSelection,
} from "@/lib/review/fix-draft";

export async function fetchReviewFixDraft(
  selection: ReviewFixSelection,
  signal?: AbortSignal,
  confirm = false,
  expectedViewerId?: string,
): Promise<ReviewFixDraft> {
  const path = `/api/github/pr-reviews/${encodeURIComponent(selection.runId)}/start-fix`;
  const res = await fetch(
    confirm ? path : `${path}?${reviewFixQuery(selection).toString()}`,
    {
      cache: "no-store",
      signal,
      ...(confirm
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...selection, confirm: true }),
          }
        : {}),
    },
  );
  const result = (await res.json().catch(() => null)) as {
    draft?: ReviewFixDraft;
    error?: string;
    userId?: string;
  } | null;
  if (!res.ok || !result?.draft)
    throw new Error(result?.error ?? "Could not verify the review. Try again.");
  if (expectedViewerId && result.userId !== expectedViewerId) {
    throw new Error("Review draft account could not be verified.");
  }
  return result.draft;
}

export function ReviewFixDraftDialog({
  selection,
  onClose,
}: {
  selection: ReviewFixSelection;
  onClose: () => void;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<ReviewFixDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setDraft(null);
    setError(null);
    setLoading(true);
    void (async () => {
      try {
        const next = await fetchReviewFixDraft(selection, controller.signal);
        if (!controller.signal.aborted) setDraft(next);
      } catch (err) {
        if (!controller.signal.aborted)
          setError(
            err instanceof Error ? err.message : "Could not verify the review.",
          );
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [selection, attempt]);
  async function openDraft() {
    if (!draft || confirming) return;
    setConfirming(true);
    setError(null);
    try {
      const confirmed = await fetchReviewFixDraft(
        draft.selection,
        undefined,
        true,
      );
      router.push(reviewFixDraftHref(confirmed));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open draft.");
    } finally {
      setConfirming(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !confirming) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Prepare a review fix</DialogTitle>
          <DialogDescription>
            Open a new chat with the selected findings. Nothing runs or consumes
            credits until you press Send.
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            Verifying repository and reviewed commit…
          </p>
        ) : null}
        {error ? (
          <div role="alert" className="space-y-2 text-sm text-destructive">
            <p>{error}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAttempt((x) => x + 1)}
            >
              Check again
            </Button>
          </div>
        ) : null}
        {draft ? (
          <div className="space-y-3 text-sm">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 rounded-lg border p-3">
              <dt className="text-muted-foreground">Repository</dt>
              <dd className="min-w-0 break-all">
                {draft.repoOwner}/{draft.repoName} · PR #{draft.prNumber}
              </dd>
              <dt className="text-muted-foreground">Branch</dt>
              <dd className="min-w-0 break-all">{draft.branch}</dd>
              <dt className="text-muted-foreground">Reviewed commit</dt>
              <dd className="min-w-0 break-all font-mono text-xs">
                {draft.selection.expectedHeadSha}
              </dd>
              <dt className="text-muted-foreground">Approval mode</dt>
              <dd>Ask · automatic push off</dd>
            </dl>
            <p className="font-medium">
              Selected findings ({draft.findings.length})
            </p>
            <ul className="max-h-40 space-y-2 overflow-y-auto rounded-lg border p-3">
              {draft.findings.map((f, i) => (
                <li key={`${i}-${f.title}`} className="break-words">
                  <span className="font-medium">{f.title}</span>
                  {f.file ? (
                    <span className="block break-all text-xs text-muted-foreground">
                      {f.file}
                      {f.line ? `:${f.line}` : ""}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              A later coding turn uses your usual model credits and workspace
              allowance. Review history stays read-only. You can edit the draft
              before sending.
            </p>
          </div>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={confirming}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!draft || loading || confirming || Boolean(error)}
            onClick={() => void openDraft()}
          >
            {confirming ? "Verifying…" : "Open fix draft"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
