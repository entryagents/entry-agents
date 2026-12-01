"use client";

import {
  AlertTriangle,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  revokeAllGitHubTokens,
  revokeAllVercelTokens,
} from "@/lib/admin/actions";

export function DangerZoneSection() {
  const [targetAction, setTargetAction] = useState<
    "github" | "vercel" | "sandboxes" | "reconcile" | null
  >(null);
  const [isExecuting, setIsExecuting] = useState(false);

  async function handleConfirm() {
    if (!targetAction) return;
    setIsExecuting(true);

    try {
      if (targetAction === "github") {
        const result = await revokeAllGitHubTokens();
        if (result.success) {
          toast.success("All GitHub tokens revoked", {
            description: `Revoked ${result.revokedTokens ?? 0} tokens at GitHub, deleted ${result.deletedAccounts ?? 0} account links and ${result.deletedInstallations ?? 0} installations.`,
          });
        } else {
          toast.error(result.error ?? "Failed to revoke tokens");
        }
      } else if (targetAction === "vercel") {
        const result = await revokeAllVercelTokens();
        if (result.success) {
          toast.success("All Vercel tokens revoked", {
            description: `Revoked ${result.revokedTokens ?? 0} tokens at Vercel, deleted ${result.deletedAccounts ?? 0} account links and ${result.deletedSessions ?? 0} sessions.`,
          });
          setTimeout(() => {
            window.location.href = "/";
          }, 1500);
        } else {
          toast.error(result.error ?? "Failed to revoke tokens");
        }
      } else if (targetAction === "sandboxes") {
        const res = await fetch("/api/admin/sandboxes", { method: "DELETE" });
        const data = await res.json();
        if (res.ok && data.success) {
          toast.success("All Boxd Sandboxes Purged", {
            description: `Successfully deleted ${data.deletedCount ?? 0} machines. Capacity restored.`,
          });
        } else {
          toast.error("Failed to purge sandboxes", {
            description: data.error || "Unknown error occurred",
          });
        }
      } else if (targetAction === "reconcile") {
        const res = await fetch("/api/admin/reconcile-runs", {
          method: "POST",
        });
        const data = await res.json();
        if (res.ok && data.success) {
          toast.success("Database Reconciled", {
            description: `Reset ${data.fixedChatsCount ?? 0} stale chats, ${data.fixedSessionsCount ?? 0} running sessions, cleared ${data.clearedLocksCount ?? 0} locks.`,
          });
        } else {
          toast.error("Failed to reconcile runs", {
            description: data.error || "Unknown error occurred",
          });
        }
      }
    } catch {
      toast.error("An unexpected error occurred");
    } finally {
      setIsExecuting(false);
      setTargetAction(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Maintenance & Telemetry Recovery */}
      <Card className="rounded-xl border-border">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-medium">
            <RefreshCw
              className="size-4 text-muted-foreground"
              strokeWidth={1.5}
            />
            Infrastructure maintenance
          </CardTitle>
          <CardDescription className="text-xs">
            Reconcile runtime locks, clean stuck agent runs, and purge sandboxes
            to free capacity
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="divide-y divide-border border-t border-border">
            {/* Purge Boxd Sandboxes */}
            <div className="flex flex-col justify-between gap-3 px-6 py-4 sm:flex-row sm:items-center">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Purge all active Boxd sandboxes
                </p>
                <p className="text-xs text-muted-foreground">
                  Terminate all machines across Boxd cloud to free sandbox
                  capacity
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setTargetAction("sandboxes")}
              >
                <Trash2 className="mr-1.5 size-3.5" strokeWidth={1.5} />
                Purge sandboxes
              </Button>
            </div>

            {/* Reconcile Stale Runs */}
            <div className="flex flex-col justify-between gap-3 px-6 py-4 sm:flex-row sm:items-center">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Reconcile stale agent runs &amp; locks
                </p>
                <p className="text-xs text-muted-foreground">
                  Reset chats stuck in queued or running with dead streams to
                  idle and clear stale billing locks
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={() => setTargetAction("reconcile")}
              >
                <RefreshCw className="mr-1.5 size-3.5" strokeWidth={1.5} />
                Reconcile runs
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Destructive Actions */}
      <Card className="border-destructive/30 bg-destructive/5">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm font-medium text-destructive">
            <ShieldAlert className="size-4" strokeWidth={1.5} />
            Destructive token actions
          </CardTitle>
          <CardDescription className="text-xs text-destructive/75">
            These actions cannot be undone; proceed with caution
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="divide-y divide-destructive/20 border-t border-destructive/20">
            {/* Revoke Vercel tokens */}
            <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
              <p className="text-sm text-destructive/85">
                Invalidate all user sessions by revoking all Vercel tokens
              </p>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setTargetAction("vercel")}
              >
                Revoke
              </Button>
            </div>

            {/* Revoke GitHub tokens */}
            <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
              <p className="text-sm text-destructive/85">
                Force all users to reconnect GitHub by revoking all GitHub
                tokens and installations
              </p>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setTargetAction("github")}
              >
                Revoke
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Confirmation dialog */}
      <Dialog
        open={targetAction !== null}
        onOpenChange={(open) => {
          if (!open) setTargetAction(null);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert
                className="size-5 text-destructive"
                strokeWidth={1.5}
              />
              {targetAction === "github"
                ? "Revoke all GitHub tokens?"
                : targetAction === "vercel"
                  ? "Revoke all Vercel tokens?"
                  : targetAction === "sandboxes"
                    ? "Purge all Boxd sandboxes?"
                    : "Reconcile stale runs & locks?"}
            </DialogTitle>
            <DialogDescription className="space-y-3">
              <span className="block">
                {targetAction === "github"
                  ? "This will delete all GitHub account links and app installations for every user. All users will need to reconnect their GitHub account."
                  : targetAction === "vercel"
                    ? "This will delete all Vercel account links and invalidate every active session. All users — including you — will be logged out immediately."
                    : targetAction === "sandboxes"
                      ? "This will immediately terminate and delete every VM machine created on Boxd. Any active terminals will disconnect, freeing up machine capacity."
                      : "This will scan the database for chats frozen in active states whose streams died, reset them to idle, clear billing run locks, and mark completed sessions."}
              </span>
              {targetAction === "vercel" && (
                <span className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-600 dark:text-amber-400">
                  <AlertTriangle
                    className="mt-0.5 size-4 shrink-0"
                    strokeWidth={1.5}
                  />
                  You will be signed out and redirected to login after this
                  action completes.
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={isExecuting}>
                Cancel
              </Button>
            </DialogClose>
            <Button
              variant={targetAction === "reconcile" ? "default" : "destructive"}
              onClick={handleConfirm}
              disabled={isExecuting}
            >
              {isExecuting ? (
                <Loader2 className="size-4 animate-spin" strokeWidth={1.5} />
              ) : null}
              {isExecuting
                ? "Executing…"
                : targetAction === "reconcile"
                  ? "Reconcile now"
                  : "Confirm & execute"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
