"use client";

import { AlertTriangle, Loader2, Route } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import {
  getAdminAutoModeEnabled,
  setAdminAutoModeEnabled,
} from "@/lib/admin/actions";

export function AdminAutoModeSection() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getAdminAutoModeEnabled()
      .then((value) => {
        if (!cancelled) setEnabled(value);
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load Auto mode status.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleToggle(nextEnabled: boolean) {
    if (enabled === null) return;
    const previous = enabled;
    setPending(true);
    setEnabled(nextEnabled);
    try {
      await setAdminAutoModeEnabled(nextEnabled);
      toast.success(
        nextEnabled
          ? "Auto mode enabled in the model selector"
          : "Auto mode disabled across the platform",
      );
    } catch (err) {
      setEnabled(previous);
      toast.error(
        err instanceof Error ? err.message : "Failed to update Auto mode.",
      );
    } finally {
      setPending(false);
    }
  }

  if (error) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 py-6 text-sm text-destructive">
          <AlertTriangle className="size-4" strokeWidth={1.5} />
          {error}
        </CardContent>
      </Card>
    );
  }

  if (enabled === null) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Loading Auto mode status…
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Route className="size-4" strokeWidth={1.5} />
          Auto mode
        </CardTitle>
        <CardDescription>
          Controls whether users can pick Auto (smart model routing) in the chat
          model selector. Turning this off hides Auto immediately and routes any
          existing Auto chats to the live default model.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2.5">
          <div className="space-y-0.5">
            <p className="text-sm font-medium">
              {enabled ? "Auto mode is enabled" : "Auto mode is disabled"}
            </p>
            <p className="text-xs text-muted-foreground">
              {enabled
                ? "Users can choose Auto in the model selector."
                : "Hidden from the model selector; users pick a specific model."}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {pending && (
              <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
            )}
            <Switch
              checked={enabled}
              disabled={pending}
              onCheckedChange={(checked) => void handleToggle(checked)}
              aria-label="Toggle Auto mode"
            />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
