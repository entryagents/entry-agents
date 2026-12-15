"use client";

import { Check, Eye, EyeOff, Loader2, Lock } from "lucide-react";
import { useState } from "react";
import type { ToolRenderState } from "@/app/lib/render-tool";
import { ToolLayout } from "../tool-layout";

export type CredentialField = {
  key: string;
  label?: string;
  secret?: boolean;
  placeholder?: string;
};

export type RequestCredentialsInputData = {
  service?: string;
  fields?: CredentialField[];
};

/**
 * Quiet timeline row for `request_credentials` (100% mirrors AskUserQuestionRenderer).
 * The interactive masked form renders inside ChatComposer while waiting for input.
 */
export function RequestCredentialsRenderer({
  part,
  state,
}: {
  part: { input?: unknown; output?: unknown; state?: string };
  state: ToolRenderState;
}) {
  const input =
    part.input && typeof part.input === "object"
      ? (part.input as RequestCredentialsInputData)
      : {};
  const output =
    part.state === "output-available" &&
    part.output &&
    typeof part.output === "object"
      ? (part.output as {
          saved?: boolean;
          declined?: boolean;
          keys?: string[];
        })
      : undefined;

  const service = input.service || "Credentials";
  const fields = Array.isArray(input.fields) ? input.fields : [];
  const isWaiting = part.state === "input-available";
  const isStreaming = part.state === "input-streaming";
  const isDeclined = Boolean(output?.declined);
  const isSaved = Boolean(output?.saved);

  const summary = isStreaming
    ? "Preparing credential request"
    : isWaiting
      ? "Waiting for credentials"
      : isDeclined
        ? "Skipped"
        : isSaved
          ? "Saved"
          : service;

  const meta =
    fields.length > 0
      ? `${fields.length} ${fields.length === 1 ? "key" : "keys"}`
      : undefined;

  const displayState = isWaiting ? { ...state, interrupted: false } : state;

  return (
    <ToolLayout
      name={service}
      summary={summary}
      meta={meta}
      state={displayState}
      icon={<Lock className="h-3.5 w-3.5" />}
      nameClassName={state.denied || isDeclined ? "text-red-500" : undefined}
    />
  );
}

/**
 * Renders directly inside `.sable-cmp-card` in ChatComposer (100% matching the
 * AskUserQuestion composer surface), with zero extra icons or boilerplate copy.
 */
export function InlineCredentialsPanel({
  input,
  onSaved,
  onCancel,
}: {
  input: RequestCredentialsInputData;
  onSaved: (keys: string[]) => void;
  onCancel: () => void;
}) {
  const service = input.service || "Credentials";
  const fields = Array.isArray(input.fields) ? input.fields : [];

  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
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
        const res = await fetch("/api/settings/secrets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: field.key,
            value: val,
            injectInSandbox: true,
            upsert: true,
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
      setValues({});
      onSaved(savedKeys);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save credentials",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(e) => void handleSave(e)} className="flex flex-col">
      <div className="flex items-center justify-between border-b border-border/60 px-4 py-2.5">
        <span className="text-[13px] font-medium text-foreground">
          {service}
        </span>
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
        >
          Skip
        </button>
      </div>

      <div className="space-y-2.5 px-4 py-3">
        {fields.map((field, idx) => {
          const isSecret = field.secret !== false;
          const isShown = Boolean(revealed[field.key]);
          return (
            <div key={field.key} className="space-y-1">
              <label
                htmlFor={`cred-${field.key}`}
                className="block font-mono text-[11px] font-medium text-muted-foreground"
              >
                {field.key}
              </label>
              <div className="relative flex items-center">
                <input
                  id={`cred-${field.key}`}
                  type={isSecret && !isShown ? "password" : "text"}
                  autoComplete="off"
                  autoFocus={idx === 0}
                  value={values[field.key] ?? ""}
                  onChange={(e) =>
                    setValues((prev) => ({
                      ...prev,
                      [field.key]: e.target.value,
                    }))
                  }
                  placeholder={field.placeholder ?? "Paste value"}
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 pr-9 text-base text-foreground placeholder:text-muted-foreground focus:border-foreground/40 focus:outline-none sm:text-xs"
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
          <p className="rounded-lg border border-destructive/40 bg-destructive/15 px-2.5 py-1.5 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-border/60 px-4 py-2.5">
        <button
          type="submit"
          disabled={!canSubmit}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-35"
        >
          {saving ? (
            <Loader2 className="size-3 animate-spin" />
          ) : (
            <Check className="size-3" strokeWidth={2} />
          )}
          <span>{saving ? "Saving…" : "Save"}</span>
        </button>
      </div>
    </form>
  );
}
