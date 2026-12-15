"use client";

import {
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import type { ToolRenderState } from "@/app/lib/render-tool";

type CredentialField = {
  key: string;
  label: string;
  secret?: boolean;
  placeholder?: string;
};

type RequestCredentialsInput = {
  service?: string;
  reason?: string;
  fields?: CredentialField[];
};

export function RequestCredentialsRenderer({
  part,
  onSaved,
  onCancel,
}: {
  part: { input?: unknown; state?: string };
  state?: ToolRenderState;
  onSaved?: (keys: string[]) => void;
  onCancel?: () => void;
}) {
  const input =
    part.input && typeof part.input === "object"
      ? (part.input as RequestCredentialsInput)
      : {};
  const service = input.service || "Service";
  const fields = Array.isArray(input.fields) ? input.fields : [];

  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit =
    fields.length > 0 &&
    fields.every((f) => (values[f.key] ?? "").trim().length > 0) &&
    !saving;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      for (const field of fields) {
        const val = (values[field.key] ?? "").trim();
        const res = await fetch("/api/secrets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: field.key,
            value: val,
            description: `${service} — ${field.label}`,
          }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(body.error ?? `Failed to save ${field.key}`);
        }
      }
      const savedKeys = fields.map((f) => f.key);
      setSaved(true);
      setValues({});
      if (onSaved) {
        onSaved(savedKeys);
      } else if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("entry:composio-connect-completed", {
            detail: {
              toolkit: service,
              keys: savedKeys,
            },
          }),
        );
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save credentials",
      );
    } finally {
      setSaving(false);
    }
  };

  if (saved) {
    return (
      <div className="my-2 flex items-center gap-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
          <Check className="size-3.5" strokeWidth={2} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">
            Saved {service} credentials to your encrypted vault
          </p>
          <p className="truncate font-mono text-[11px] text-muted-foreground">
            {fields.map((f) => f.key).join(" · ")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => void handleSave(e)}
      className="my-2 overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex items-center gap-2.5 border-b border-border/60 px-3.5 py-3">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
          <KeyRound className="size-3.5" strokeWidth={1.7} />
        </div>
        <p className="text-[13px] font-medium text-foreground">
          {service} credentials
        </p>
      </div>

      <div className="space-y-2.5 px-3.5 py-3">
        {fields.map((field) => {
          const isSecret = field.secret !== false;
          const isShown = Boolean(revealed[field.key]);
          return (
            <div key={field.key} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`cred-${field.key}`}
                  className="text-xs font-medium text-foreground"
                >
                  {field.label}
                </label>
                <span className="font-mono text-[10.5px] text-muted-foreground">
                  {field.key}
                </span>
              </div>
              <div className="relative flex items-center">
                <input
                  id={`cred-${field.key}`}
                  type={isSecret && !isShown ? "password" : "text"}
                  autoComplete="off"
                  value={values[field.key] ?? ""}
                  onChange={(e) =>
                    setValues((prev) => ({
                      ...prev,
                      [field.key]: e.target.value,
                    }))
                  }
                  placeholder={
                    field.placeholder ?? `Enter ${field.label.toLowerCase()}`
                  }
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 pr-9 text-sm text-foreground placeholder:text-muted-foreground focus:border-foreground/40 focus:outline-none sm:text-xs"
                />
                {isSecret ? (
                  <button
                    type="button"
                    onClick={() =>
                      setRevealed((prev) => ({
                        ...prev,
                        [field.key]: !prev[field.key],
                      }))
                    }
                    aria-label={isShown ? "Hide value" : "Show value"}
                    className="absolute right-2 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  >
                    {isShown ? (
                      <EyeOff className="size-3.5" strokeWidth={1.6} />
                    ) : (
                      <Eye className="size-3.5" strokeWidth={1.6} />
                    )}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}

        {error ? (
          <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-3.5 py-2.5">
        <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <ShieldCheck className="size-3.5 shrink-0" strokeWidth={1.6} />
          <span>Saved encrypted to API Keys, never echoed in chat</span>
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {onCancel ? (
            <button
              type="button"
              onClick={onCancel}
              disabled={saving}
              className="inline-flex h-8 shrink-0 items-center rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
            >
              Skip
            </button>
          ) : null}
          <button
            type="submit"
            disabled={!canSubmit}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : null}
            <span>{saving ? "Saving…" : "Save & continue"}</span>
          </button>
        </div>
      </div>
    </form>
  );
}
