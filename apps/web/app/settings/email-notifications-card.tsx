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
}

const EMAIL_TOGGLE_ITEMS: readonly EmailToggleItem[] = [
  {
    key: "taskCompleted",
    label: "Background task completed",
  },
  {
    key: "taskFailed",
    label: "Background task failed",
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
      <div className="flex items-center gap-3 border-b border-border/60 pb-4">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40">
          <Mail className="h-4 w-4 text-muted-foreground" />
        </div>
        <h2 className="text-base font-medium text-foreground">
          Email notifications
        </h2>
      </div>

      <div className="divide-y divide-border/60">
        {loading ? (
          <div className="space-y-3 pt-4">
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
        ) : (
          EMAIL_TOGGLE_ITEMS.map((item) => {
            const checked = emailPrefs[item.key];
            return (
              <div
                key={item.key}
                className="flex items-center justify-between gap-4 py-3.5"
              >
                <label
                  htmlFor={`email-pref-${item.key}`}
                  className="text-sm font-medium text-foreground"
                >
                  {item.label}
                </label>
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
