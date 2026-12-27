"use client";

import { AlertTriangle, Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import { useState } from "react";
import Link from "next/link";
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
  const [targetAction, setTargetAction] = useState<"github" | "vercel" | null>(
    null,
  );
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
            Inspect workspace capacity and workflow recovery evidence.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="divide-y divide-border border-t border-border">
            <div className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Bulk deletion is disabled
                </p>
                <p className="text-xs text-muted-foreground">
                  Verify each workspace backup before deleting an individual
                  machine.
                </p>
              </div>
              <Button asChild variant="outline" size="sm" className="shrink-0">
                <Link href="/settings/admin/sandboxes">View sandbox costs</Link>
              </Button>
            </div>
            <div className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-medium text-foreground">
                  Blanket reconciliation is disabled
                </p>
                <p className="text-xs text-muted-foreground">
                  Recovery requires verified evidence for each individual run to
                  avoid interrupting healthy work.
                </p>
              </div>
              <Button asChild variant="outline" size="sm" className="shrink-0">
                <Link href="/settings/admin/workflows">
                  View workflow telemetry
                </Link>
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
                : "Revoke all Vercel tokens?"}
            </DialogTitle>
            <DialogDescription className="space-y-3">
              <span className="block">
                {targetAction === "github"
                  ? "This will delete all GitHub account links and app installations for every user. All users will need to reconnect their GitHub account."
                  : "This will delete all Vercel account links and invalidate every active session. All users — including you — will be logged out immediately."}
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
              variant="destructive"
              onClick={handleConfirm}
              disabled={isExecuting}
            >
              {isExecuting ? (
                <Loader2 className="size-4 animate-spin" strokeWidth={1.5} />
              ) : null}
              {isExecuting ? "Executing…" : "Confirm & execute"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
