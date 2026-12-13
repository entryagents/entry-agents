"use client";

import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  Plus,
  Search,
  Terminal,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useUserSecrets,
  type UserSecretSummary,
} from "@/hooks/use-user-secrets";
import { SECRET_QUICK_PRESETS, type SecretQuickPreset } from "./secret-presets";

export function SecretsSectionSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-9 w-full max-w-xs rounded-lg" />
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-[68px] bg-background" />
        ))}
      </div>
    </div>
  );
}

export function SecretsSection() {
  const { secrets, loading, error, createSecret, updateSecret, deleteSecret } =
    useUserSecrets();

  const [modalOpen, setModalOpen] = useState(false);
  const [editingSecret, setEditingSecret] = useState<UserSecretSummary | null>(
    null,
  );
  const [activePreset, setActivePreset] = useState<SecretQuickPreset | null>(
    null,
  );

  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [showValue, setShowValue] = useState(false);
  const [allowedUrl, setAllowedUrl] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [search, setSearch] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const savedNames = useMemo(
    () => new Set(secrets.map((s) => s.name.toUpperCase())),
    [secrets],
  );

  const filteredPresets = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return SECRET_QUICK_PRESETS;
    return SECRET_QUICK_PRESETS.filter(
      (p) =>
        p.label.toLowerCase().includes(q) ||
        p.envName.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q),
    );
  }, [search]);

  const openNewModal = (preset?: SecretQuickPreset) => {
    setEditingSecret(null);
    setActivePreset(preset ?? null);
    setName(preset?.envName ?? "");
    setValue("");
    setShowValue(false);
    setAllowedUrl(preset?.hostHint ?? "");
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (secret: UserSecretSummary) => {
    setEditingSecret(secret);
    setActivePreset(null);
    setName(secret.name);
    setValue("");
    setShowValue(false);
    setAllowedUrl(secret.allowedHosts[0] ?? "");
    setFormError(null);
    setModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const normalizedName = name.trim().toUpperCase();
    if (!normalizedName) {
      setFormError("Key name is required");
      return;
    }
    if (!editingSecret && !value.trim()) {
      setFormError("API key value is required");
      return;
    }

    const trimmedUrl = allowedUrl.trim();
    const allowedHosts = trimmedUrl ? [trimmedUrl] : [];

    setIsSubmitting(true);
    try {
      if (editingSecret) {
        await updateSecret(editingSecret.id, {
          name: normalizedName,
          ...(value.trim() ? { value: value.trim() } : {}),
          allowedHosts,
          injectInSandbox: allowedHosts.length === 0,
        });
        toast.success(`Updated ${normalizedName}`);
      } else {
        await createSecret({
          name: normalizedName,
          value: value.trim(),
          allowedHosts,
          injectInSandbox: allowedHosts.length === 0,
        });
        toast.success(`Saved ${normalizedName}`);
      }
      setModalOpen(false);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Failed to save API key",
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (secret: UserSecretSummary) => {
    setDeletingId(secret.id);
    try {
      await deleteSecret(secret.id);
      toast.success(`Removed ${secret.name}`);
    } finally {
      setDeletingId(null);
    }
  };

  const handleCopyRef = (secret: UserSecretSummary) => {
    const ref = `{{SECRET:${secret.name}}}`;
    void navigator.clipboard?.writeText(ref);
    setCopiedId(secret.id);
    toast.success(`Copied ${ref}`);
    window.setTimeout(() => setCopiedId(null), 1600);
  };

  if (loading) {
    return <SecretsSectionSkeleton />;
  }

  return (
    <div className="space-y-6">
      {error ? (
        <p className="text-xs text-destructive">Failed to load API keys</p>
      ) : null}

      {/* Top bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative w-full sm:max-w-xs">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            strokeWidth={1.5}
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search providers or keys…"
            className="h-9 w-full rounded-lg border border-border/70 bg-background pl-9 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground/40 focus:outline-none"
          />
        </div>
        <button
          type="button"
          onClick={() => openNewModal()}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90"
        >
          <Plus className="size-3.5" strokeWidth={1.5} />
          <span>Add API key</span>
        </button>
      </div>

      {/* Saved Keys Vault */}
      {secrets.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-medium text-foreground">Saved keys</h2>
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {secrets.length} encrypted
            </span>
          </div>

          <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-background">
            {secrets.map((secret) => {
              const isHostLocked = secret.allowedHosts.length > 0;
              const isCopied = copiedId === secret.id;
              return (
                <div
                  key={secret.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="font-mono text-xs font-medium text-foreground">
                        {secret.name}
                      </code>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {secret.maskedHint}
                      </span>
                      {isHostLocked ? (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          <Lock className="size-2.5" strokeWidth={1.5} />
                          <span className="max-w-[180px] truncate font-mono">
                            {secret.allowedHosts[0]}
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          <Terminal className="size-2.5" strokeWidth={1.5} />
                          <span>Sandbox env</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleCopyRef(secret)}
                      title={`Copy {{SECRET:${secret.name}}} for MCP headers or web_fetch`}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 bg-card px-2 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      {isCopied ? (
                        <Check
                          className="size-3 text-emerald-500"
                          strokeWidth={1.7}
                        />
                      ) : (
                        <Copy className="size-3" strokeWidth={1.5} />
                      )}
                      <span>Copy ref</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Edit ${secret.name}`}
                      onClick={() => openEditModal(secret)}
                      className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Pencil className="size-3.5" strokeWidth={1.5} />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${secret.name}`}
                      disabled={deletingId === secret.id}
                      onClick={() => void handleDelete(secret)}
                      className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                    >
                      {deletingId === secret.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="size-3.5" strokeWidth={1.5} />
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-dashed border-border/70 px-4 py-4">
          <div className="flex items-center gap-3">
            <KeyRound
              className="size-4 shrink-0 text-muted-foreground"
              strokeWidth={1.5}
            />
            <div className="text-xs">
              <p className="font-medium text-foreground">No API keys saved</p>
              <p className="text-muted-foreground">
                Pick a provider below or add a custom key. Values stay encrypted
                and are auto-redacted from tool outputs.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Quick-add Provider Directory */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-medium text-foreground">
            Popular API-key providers
          </h2>
          <span className="text-[11px] text-muted-foreground">
            Pre-fills env name & host lock
          </span>
        </div>

        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
          {filteredPresets.map((preset) => {
            const isSaved = savedNames.has(preset.envName);
            return (
              <div
                key={preset.id}
                className="flex items-center justify-between gap-3 bg-background px-4 py-3 transition-colors hover:bg-muted/20"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {preset.label}
                    </span>
                    <code className="hidden rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline">
                      {preset.envName}
                    </code>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {preset.description}
                  </p>
                </div>

                {isSaved ? (
                  <span className="inline-flex h-7 shrink-0 items-center gap-1 px-2 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <Check className="size-3" strokeWidth={1.7} />
                    <span>Saved</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => openNewModal(preset)}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                  >
                    <Plus className="size-3" strokeWidth={1.5} />
                    <span>Add</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Concise usage note */}
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        Host-locked keys are sent server-side via{" "}
        <code className="rounded bg-blue-500/10 px-1 py-0.5 font-mono text-blue-700 dark:bg-sky-400/12 dark:text-sky-300">
          {"{{SECRET:NAME}}"}
        </code>{" "}
        in MCP headers or <code className="font-mono">web_fetch</code> without
        exposing plaintext to the sandbox. Leave URL blank to inject as{" "}
        <code className="font-mono">$NAME</code> in sandbox commands.
      </p>

      {/* Add / Edit Key Modal */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold">
              {editingSecret
                ? `Edit ${editingSecret.name}`
                : activePreset
                  ? `Add ${activePreset.label} API key`
                  : "Add API key"}
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Encrypted at rest and automatically redacted from agent logs.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-3.5">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-foreground">
                Key name
              </span>
              <input
                type="text"
                value={name}
                onChange={(e) =>
                  setName(
                    e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ""),
                  )
                }
                placeholder="OPENAI_API_KEY"
                autoComplete="off"
                className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-foreground">
                {editingSecret
                  ? "New value (leave blank to keep existing)"
                  : "Secret value"}
              </span>
              <div className="relative">
                <input
                  type={showValue ? "text" : "password"}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  placeholder={
                    editingSecret?.maskedHint ??
                    activePreset?.placeholder ??
                    "sk_live_..."
                  }
                  autoComplete="new-password"
                  className="h-9 w-full rounded-lg border border-border/70 bg-background pl-3 pr-9 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowValue((v) => !v)}
                  aria-label={showValue ? "Hide value" : "Show value"}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                >
                  {showValue ? (
                    <EyeOff className="size-3.5" strokeWidth={1.5} />
                  ) : (
                    <Eye className="size-3.5" strokeWidth={1.5} />
                  )}
                </button>
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-foreground">
                Host lock{" "}
                <span className="font-normal text-muted-foreground">
                  (optional)
                </span>
              </span>
              <input
                type="text"
                value={allowedUrl}
                onChange={(e) => setAllowedUrl(e.target.value)}
                placeholder="https://api.openai.com"
                autoComplete="off"
                className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
              />
              <p className="text-[11px] text-muted-foreground">
                Restricts this key to requests matching this host. Leave blank
                to inject into sandbox scripts as{" "}
                <code className="font-mono">$NAME</code>.
              </p>
            </label>

            {formError ? (
              <p className="text-xs text-destructive">{formError}</p>
            ) : null}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="h-8 rounded-lg border border-border/70 px-3 text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
              >
                {isSubmitting ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : null}
                <span>{editingSecret ? "Save changes" : "Save key"}</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
