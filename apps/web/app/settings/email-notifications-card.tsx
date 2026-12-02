"use client";

import { Mail } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useUserPreferences } from "@/hooks/use-user-preferences";
import {
  DEFAULT_EMAIL_PREFERENCES,
  type EmailPreferenceKey,
} from "@/lib/email/preferences";

interface EmailToggleItem {
  key: EmailPreferenceKey;
  label: string;
  description: string;
}

const EMAIL_TOGGLE_ITEMS: readonly EmailToggleItem[] = [
  {
    key: "taskCompleted",
    label: "Task completed",
    description:
      "Sent when a long background run finishes while you are away from the site",
  },
  {
    key: "taskFailed",
    label: "Run stopped early",
    description:
      "Sent when a run stops with an error while you are away from the site",
  },
  {
    key: "billingAlerts",
    label: "Credit usage alerts",
    description: "Staged alerts at 70%, 90%, and 100% of your credits used",
  },
  {
    key: "pullRequests",
    label: "Pull requests opened",
    description: "Sent when Entry opens a pull request on a connected repo",
  },
  {
    key: "securityAlerts",
    label: "New sign-in alerts",
    description: "Sent when your account is accessed from a new location",
  },
];

export function EmailNotificationsCard() {
  const { preferences, loading, updatePreferences } = useUserPreferences();
  const [savingKey, setSavingKey] = useState<EmailPreferenceKey | null>(null);

  const emailPrefs = preferences?.emailPreferences ?? DEFAULT_EMAIL_PREFERENCES;

  async function handleToggle(key: EmailPreferenceKey, nextValue: boolean) {
    setSavingKey(key);
    try {
      await updatePreferences({
        emailPreferences: {
          ...emailPrefs,
          [key]: nextValue,
        },
      });
      toast.success("Email preferences saved");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to save email preferences",
      );
    } finally {
      setSavingKey(null);
    }
  }

  return (
    <section
      id="notifications"
      className="rounded-xl border border-border/70 bg-card p-5"
    >
      <div className="flex items-start gap-3 border-b border-border/60 pb-4">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40">
          <Mail className="h-4 w-4 text-muted-foreground" />
        </div>
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">
            Email notifications
          </h2>
          <p className="text-sm text-muted-foreground">
            Choose which emails Entry sends to your inbox
          </p>
        </div>
      </div>

      <div className="divide-y divide-border/60">
        {loading ? (
          <div className="space-y-3 pt-4">
            <Skeleton className="h-12 w-full rounded-lg" />
            <Skeleton className="h-12 w-full rounded-lg" />
            <Skeleton className="h-12 w-full rounded-lg" />
          </div>
        ) : (
          EMAIL_TOGGLE_ITEMS.map((item) => {
            const checked = emailPrefs[item.key];
            return (
              <div
                key={item.key}
                className="flex items-center justify-between gap-4 py-4"
              >
                <div className="min-w-0 space-y-0.5">
                  <label
                    htmlFor={`email-pref-${item.key}`}
                    className="block text-sm font-medium text-foreground"
                  >
                    {item.label}
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {item.description}
                  </p>
                </div>
                <Switch
                  id={`email-pref-${item.key}`}
                  checked={checked}
                  disabled={savingKey !== null}
                  onCheckedChange={(value) => handleToggle(item.key, value)}
                />
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
