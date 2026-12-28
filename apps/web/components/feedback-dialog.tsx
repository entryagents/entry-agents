"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Bug,
  Heart,
  Lightbulb,
  Loader2,
  MessageSquare,
  Minus,
  Send,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";

export type FeedbackDraft = {
  category: "bug" | "feature" | "general";
  sentiment: "love" | "good" | "neutral" | "bad";
  title: string;
  message: string;
};

interface FeedbackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** Optional factual preset supplied only by explicit issue-report actions. */
  preset?: FeedbackDraft;
}

const CATEGORIES = [
  { id: "bug", label: "Bug report", icon: Bug },
  { id: "feature", label: "Feature request", icon: Lightbulb },
  { id: "general", label: "General", icon: MessageSquare },
] as const;

const SENTIMENTS = [
  { id: "love", icon: Heart, label: "Loved it" },
  { id: "good", icon: ThumbsUp, label: "Good" },
  { id: "neutral", icon: Minus, label: "Neutral" },
  { id: "bad", icon: ThumbsDown, label: "Needs work" },
] as const;

export function FeedbackDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  preset,
}: FeedbackDialogProps) {
  const [category, setCategory] = useState<"bug" | "feature" | "general">(
    preset?.category ?? "general",
  );
  const [sentiment, setSentiment] = useState<
    "love" | "good" | "neutral" | "bad"
  >(preset?.sentiment ?? "good");
  const [title, setTitle] = useState(preset?.title ?? "");
  const [message, setMessage] = useState(preset?.message ?? "");
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const submission = useRef<{ body: string; key: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && inFlight.current) return;
    if (!nextOpen) setError(null);
    onOpenChange(nextOpen);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    if (!message.trim()) {
      setError("Enter feedback before sending.");
      return;
    }

    inFlight.current = true;
    setError(null);
    setSubmitting(true);
    try {
      const body = JSON.stringify({
        category,
        sentiment,
        title: title.trim() || null,
        message: message.trim(),
      });
      if (submission.current?.body !== body) {
        submission.current = { body, key: crypto.randomUUID() };
      }
      const res = await fetch("/api/feedback", {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": submission.current.key,
        },
        body,
      });

      if (!res.ok) {
        setError("Could not send feedback. Try again.");
        return;
      }

      submission.current = null;
      toast.success("Feedback submitted", {
        description: "Thank you for helping improve Entry.",
      });
      // A known issue's next report starts from its factual preset. Ordinary
      // sidebar feedback retains its existing category and sentiment behavior.
      setTitle(preset?.title ?? "");
      setMessage(preset?.message ?? "");
      if (preset) {
        setCategory(preset.category);
        setSentiment(preset.sentiment);
      }
      // Only known success closes the dialog while its request is in flight.
      onOpenChange(false);
    } catch {
      // No HTTP response establishes whether the server accepted the request.
      setError("Delivery unconfirmed. You can retry.");
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="flex w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] max-w-md flex-col gap-3 overflow-hidden p-4 sm:p-5"
        onCloseAutoFocus={onCloseAutoFocus}
        showCloseButton={!submitting}
        onEscapeKeyDown={(event) => {
          if (inFlight.current) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (inFlight.current) event.preventDefault();
        }}
      >
        <DialogHeader className="shrink-0 pr-5 text-left">
          <DialogTitle className="text-lg font-medium">
            Send feedback
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {preset
              ? "Review or edit the details before sending to the Entry team."
              : "Your feedback goes to the Entry team."}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={handleSubmit}
          aria-busy={submitting}
          className="flex min-h-0 flex-col gap-3"
        >
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-0.5 py-0.5">
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-foreground">
                Category
              </legend>
              <div className="grid grid-cols-3 gap-2">
                {CATEGORIES.map((c) => {
                  const Icon = c.icon;
                  const isSelected = category === c.id;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setCategory(c.id)}
                      aria-pressed={isSelected}
                      disabled={submitting}
                      className={`flex min-h-10 min-w-0 items-center justify-center gap-1 rounded-lg border px-1 py-1.5 text-xs font-medium transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-1 disabled:cursor-not-allowed disabled:opacity-70 sm:px-2 ${
                        isSelected
                          ? "border-foreground bg-foreground text-background"
                          : "border-border bg-background/50 text-muted-foreground hover:bg-muted hover:text-foreground"
                      }`}
                    >
                      <Icon
                        className="hidden size-3.5 shrink-0 sm:block"
                        aria-hidden="true"
                        strokeWidth={1.5}
                      />
                      <span>{c.label}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-foreground">
                {preset ? "Experience (optional)" : "Experience"}
              </legend>
              <div className="grid grid-cols-4 gap-2">
                {SENTIMENTS.map((s) => {
                  const Icon = s.icon;
                  const isSelected = sentiment === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setSentiment(s.id)}
                      aria-pressed={isSelected}
                      disabled={submitting}
                      className={`flex min-h-10 min-w-0 flex-col items-center justify-center gap-1 rounded-lg border px-1 py-1.5 text-center transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-1 disabled:cursor-not-allowed disabled:opacity-70 ${
                        isSelected
                          ? "border-foreground bg-muted text-foreground"
                          : "border-border/60 bg-muted/20 text-muted-foreground hover:bg-muted hover:text-foreground"
                      }`}
                    >
                      <Icon
                        className="size-4 shrink-0"
                        aria-hidden="true"
                        strokeWidth={1.5}
                      />
                      <span className="text-[11px]">{s.label}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <div className="space-y-1">
              <label
                htmlFor="feedback-subject-input"
                className="text-xs font-medium text-foreground"
              >
                Subject (optional)
              </label>
              <input
                id="feedback-subject-input"
                type="text"
                disabled={submitting}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Sandbox reconnect or diff viewer"
                maxLength={120}
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground focus:outline-none disabled:opacity-70"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="feedback-details-textarea"
                className="text-xs font-medium text-foreground"
              >
                Details
              </label>
              <textarea
                id="feedback-details-textarea"
                required
                disabled={submitting}
                rows={4}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Describe what happened or what you would like to see..."
                className="w-full resize-none rounded-lg border border-border bg-background p-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground focus:outline-none disabled:opacity-70"
              />
            </div>
          </div>
          {error && (
            <p role="alert" className="shrink-0 text-xs text-destructive">
              {error}
            </p>
          )}
          <DialogFooter className="shrink-0 flex-row justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => handleOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2
                    className="mr-1.5 size-3.5 animate-spin"
                    strokeWidth={1.5}
                  />
                  Sending...
                </>
              ) : (
                <>
                  <Send className="mr-1.5 size-3.5" strokeWidth={1.5} />
                  Send feedback
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
