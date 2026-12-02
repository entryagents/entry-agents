"use client";

import { GitFork, Loader2 } from "lucide-react";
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

export interface ForkTurnCandidate {
  messageId: string;
  turnNumber: number;
  totalTurns: number;
  latestAssistantMessageId: string | null;
}

interface ForkTurnDialogProps {
  candidate: ForkTurnCandidate | null;
  isForking: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirmFork: (messageId: string) => void;
}

export function ForkTurnDialog({
  candidate,
  isForking,
  onOpenChange,
  onConfirmFork,
}: ForkTurnDialogProps) {
  const isEarlierTurn =
    candidate !== null && candidate.turnNumber < candidate.totalTurns;
  const skippedStart = candidate ? candidate.turnNumber + 1 : 0;

  return (
    <Dialog open={candidate !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-medium">
            <GitFork
              className="h-4 w-4 text-muted-foreground"
              strokeWidth={1.6}
            />
            <span className="tabular-nums">
              {candidate
                ? isEarlierTurn
                  ? `Fork from turn ${candidate.turnNumber} of ${candidate.totalTurns}`
                  : "Fork this chat"
                : "Fork chat"}
            </span>
          </DialogTitle>
          <DialogDescription className="pt-1 text-sm leading-relaxed">
            {candidate && isEarlierTurn
              ? `Creates a new chat starting from turn ${candidate.turnNumber}. Turns ${skippedStart}–${candidate.totalTurns} stay in this chat and won't be included.`
              : candidate
                ? `Creates a new chat with all ${candidate.totalTurns} ${candidate.totalTurns === 1 ? "turn" : "turns"} so you can branch off without changing this thread.`
                : ""}
          </DialogDescription>
        </DialogHeader>

        <DialogFooter className="gap-2 sm:gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={isForking}>
              Cancel
            </Button>
          </DialogClose>

          {candidate &&
            isEarlierTurn &&
            candidate.latestAssistantMessageId &&
            candidate.latestAssistantMessageId !== candidate.messageId && (
              <Button
                type="button"
                variant="outline"
                disabled={isForking}
                onClick={() => {
                  if (candidate.latestAssistantMessageId) {
                    onConfirmFork(candidate.latestAssistantMessageId);
                  }
                }}
              >
                Fork full chat
              </Button>
            )}

          <Button
            type="button"
            disabled={!candidate || isForking}
            onClick={() => {
              if (candidate) {
                onConfirmFork(candidate.messageId);
              }
            }}
          >
            {isForking ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : null}
            {candidate && isEarlierTurn
              ? `Fork from turn ${candidate.turnNumber}`
              : "Fork chat"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
