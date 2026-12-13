"use client";

import { pluginManifestSchema } from "@entry-agents/agent/plugins/schema";
import {
  Blocks,
  Check,
  ChevronRight,
  Copy,
  Loader2,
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
import { Switch } from "@/components/ui/switch";
import { useUserPlugins } from "@/hooks/use-user-plugins";
import type { UserPluginSummary } from "@/lib/db/plugins";

type PluginFilter = "all" | "active" | "custom";

function toSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function PluginsSectionSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-9 w-full max-w-xs rounded-lg" />
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-[88px] bg-background" />
        ))}
      </div>
    </div>
  );
}

export function PluginsSection() {
  const {
    builtins,
    custom,
    loading,
    error,
    togglePlugin,
    createCustomPlugin,
    deletePlugin,
  } = useUserPlugins();

  const [filter, setFilter] = useState<PluginFilter>("all");
  const [search, setSearch] = useState("");
  const [togglingSlug, setTogglingSlug] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [selectedPlugin, setSelectedPlugin] =
    useState<UserPluginSummary | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  // Guided custom extension builder modal
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderName, setBuilderName] = useState("");
  const [builderDesc, setBuilderDesc] = useState("");
  const [builderCmdName, setBuilderCmdName] = useState("");
  const [builderCmdPrompt, setBuilderCmdPrompt] = useState("");
  const [builderAlwaysRule, setBuilderAlwaysRule] = useState("");
  const [advancedMode, setAdvancedMode] = useState(false);
  const [advancedJson, setAdvancedJson] = useState("");
  const [builderError, setBuilderError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const allPlugins = useMemo(
    () => [...builtins, ...custom],
    [builtins, custom],
  );

  const filteredPlugins = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allPlugins.filter((p) => {
      if (filter === "active" && !p.enabled) return false;
      if (filter === "custom" && p.source !== "custom") return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.manifest.slashCommands.some((c) => c.name.toLowerCase().includes(q))
      );
    });
  }, [allPlugins, filter, search]);

  const handleToggle = async (plugin: UserPluginSummary, enabled: boolean) => {
    setTogglingSlug(plugin.slug);
    try {
      await togglePlugin(plugin, enabled);
      toast.success(
        enabled ? `${plugin.name} enabled` : `${plugin.name} disabled`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not update extension",
      );
    } finally {
      setTogglingSlug(null);
    }
  };

  const handleCopyCommand = (cmdName: string) => {
    const slash = `/${cmdName}`;
    void navigator.clipboard?.writeText(slash);
    setCopiedCmd(cmdName);
    toast.success(`Copied ${slash} — paste into any chat`);
    window.setTimeout(() => setCopiedCmd(null), 1600);
  };

  const handleDelete = async (plugin: UserPluginSummary) => {
    if (!plugin.id) return;
    setDeletingId(plugin.id);
    try {
      await deletePlugin(plugin.id);
      if (selectedPlugin?.id === plugin.id) setSelectedPlugin(null);
      toast.success(`Deleted ${plugin.name}`);
    } finally {
      setDeletingId(null);
    }
  };

  const handleCreateExtension = async (e: React.FormEvent) => {
    e.preventDefault();
    setBuilderError(null);

    try {
      let rawManifest: unknown;
      if (advancedMode) {
        rawManifest = JSON.parse(advancedJson);
      } else {
        const cleanName = builderName.trim();
        if (!cleanName) {
          setBuilderError("Give your extension a name");
          return;
        }
        const cleanCmd = builderCmdName
          .trim()
          .replace(/^\/+/, "")
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-");
        if (!cleanCmd && !builderAlwaysRule.trim()) {
          setBuilderError(
            "Add either a /slash command or an always-on agent rule",
          );
          return;
        }
        const slug = toSlug(cleanName) || "custom-extension";
        rawManifest = {
          slug,
          name: cleanName,
          version: "1.0.0",
          description:
            builderDesc.trim() ||
            (cleanCmd
              ? `Adds /${cleanCmd} to your chat composer.`
              : "Adds custom agent rules to every session."),
          category: "custom",
          hooks: ["session.context"],
          slashCommands: cleanCmd
            ? [
                {
                  name: cleanCmd,
                  description: builderDesc.trim() || `Run /${cleanCmd}`,
                  promptTemplate:
                    builderCmdPrompt.trim() ||
                    `Execute the /${cleanCmd} workflow cleanly.`,
                },
              ]
            : [],
          rules: builderAlwaysRule.trim()
            ? { appendSystemPrompt: builderAlwaysRule.trim() }
            : {},
        };
      }

      const parsed = pluginManifestSchema.safeParse(rawManifest);
      if (!parsed.success) {
        setBuilderError(
          parsed.error.issues[0]?.message ?? "Invalid extension configuration",
        );
        return;
      }

      setSubmitting(true);
      await createCustomPlugin({ manifest: parsed.data });
      toast.success(`Created ${parsed.data.name}`);
      setBuilderOpen(false);
      setBuilderName("");
      setBuilderDesc("");
      setBuilderCmdName("");
      setBuilderCmdPrompt("");
      setBuilderAlwaysRule("");
      setAdvancedJson("");
    } catch (err) {
      setBuilderError(
        err instanceof Error ? err.message : "Could not create extension",
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <PluginsSectionSkeleton />;
  }

  return (
    <div className="space-y-5">
      {error ? (
        <p className="text-xs text-destructive">Failed to load extensions</p>
      ) : null}

      {/* Clear 1-line explainer of how Extensions work */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/40 px-4 py-3 text-xs text-muted-foreground">
        <span>
          Toggle an extension on to apply its rules automatically in every chat,
          and type its{" "}
          <code className="rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-blue-700 dark:bg-sky-400/12 dark:text-sky-300">
            /command
          </code>{" "}
          in the chat box to trigger it on demand.
        </span>
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              strokeWidth={1.5}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search extensions…"
              className="h-8 w-full rounded-lg border border-border/70 bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground/40 focus:outline-none"
            />
          </div>

          <div className="inline-flex items-center rounded-lg border border-border/70 bg-muted/30 p-0.5">
            {(
              [
                { id: "all", label: "All", count: allPlugins.length },
                {
                  id: "active",
                  label: "Active",
                  count: allPlugins.filter((p) => p.enabled).length,
                },
                { id: "custom", label: "Custom", count: custom.length },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors ${
                  filter === tab.id
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-[10px] tabular-nums opacity-70">
                  {tab.count}
                </span>
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            setBuilderError(null);
            setAdvancedMode(false);
            setBuilderOpen(true);
          }}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90"
        >
          <Plus className="size-3.5" strokeWidth={1.5} />
          <span>New extension</span>
        </button>
      </div>

      {/* Clean 2-column hairline directory */}
      {filteredPlugins.length === 0 ? (
        <div className="rounded-xl border border-border/70 py-10 text-center text-xs text-muted-foreground">
          No extensions match your filter
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
          {filteredPlugins.map((plugin) => {
            const isToggling = togglingSlug === plugin.slug;
            const commands = plugin.manifest.slashCommands;

            return (
              <div
                key={plugin.slug}
                className="flex flex-col justify-between gap-3 bg-background p-4 transition-colors hover:bg-muted/20"
              >
                <div className="flex items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setSelectedPlugin(plugin)}
                    className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none"
                  >
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {plugin.name}
                      </span>
                      {plugin.source === "custom" ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          Custom
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {plugin.description}
                    </p>
                  </button>

                  <Switch
                    checked={plugin.enabled}
                    disabled={isToggling}
                    onCheckedChange={(checked) =>
                      void handleToggle(plugin, checked)
                    }
                    aria-label={`Toggle ${plugin.name}`}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {commands.length > 0 ? (
                      commands.map((cmd) => (
                        <button
                          key={cmd.name}
                          type="button"
                          onClick={() => handleCopyCommand(cmd.name)}
                          title={`Copy /${cmd.name} to use in chat`}
                          className="inline-flex items-center gap-1 rounded-md bg-blue-500/10 px-2 py-0.5 font-mono text-[11px] text-blue-700 transition-colors hover:bg-blue-500/20 dark:bg-sky-400/12 dark:text-sky-300"
                        >
                          <span>/{cmd.name}</span>
                          {copiedCmd === cmd.name ? (
                            <Check className="size-2.5" strokeWidth={1.7} />
                          ) : (
                            <Copy
                              className="size-2.5 opacity-60"
                              strokeWidth={1.5}
                            />
                          )}
                        </button>
                      ))
                    ) : (
                      <span className="text-[11px] text-muted-foreground">
                        Runs automatically when enabled
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setSelectedPlugin(plugin)}
                    className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <span>How to use</span>
                    <ChevronRight className="size-3" strokeWidth={1.5} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Extension Details & How-To-Use Modal */}
      <Dialog
        open={Boolean(selectedPlugin)}
        onOpenChange={(open) => {
          if (!open) setSelectedPlugin(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          {selectedPlugin ? (
            <>
              <DialogHeader>
                <div className="flex items-center justify-between gap-3 pr-6">
                  <DialogTitle className="text-sm font-semibold">
                    {selectedPlugin.name}
                  </DialogTitle>
                  <Switch
                    checked={selectedPlugin.enabled}
                    disabled={togglingSlug === selectedPlugin.slug}
                    onCheckedChange={(checked) =>
                      void handleToggle(selectedPlugin, checked)
                    }
                    aria-label={`Toggle ${selectedPlugin.name}`}
                  />
                </div>
                <DialogDescription className="text-xs text-muted-foreground">
                  {selectedPlugin.description}
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4 text-xs">
                {selectedPlugin.manifest.slashCommands.length > 0 ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <Terminal
                        className="size-3.5 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                      <span>Run in chat</span>
                    </div>
                    <div className="divide-y divide-border/60 rounded-lg border border-border/70">
                      {selectedPlugin.manifest.slashCommands.map((cmd) => (
                        <div
                          key={cmd.name}
                          className="flex items-start justify-between gap-3 px-3 py-2.5"
                        >
                          <div className="space-y-0.5">
                            <code className="rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-[11px] text-blue-700 dark:bg-sky-400/12 dark:text-sky-300">
                              /{cmd.name}
                            </code>
                            <p className="text-[11px] text-muted-foreground">
                              {cmd.description}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleCopyCommand(cmd.name)}
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-card px-2 text-[11px] font-medium text-foreground hover:bg-muted"
                          >
                            <Copy className="size-3" strokeWidth={1.5} />
                            <span>Copy</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {selectedPlugin.manifest.rules.appendSystemPrompt ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <Blocks
                        className="size-3.5 text-muted-foreground"
                        strokeWidth={1.5}
                      />
                      <span>Always-on behavior when enabled</span>
                    </div>
                    <p className="rounded-lg border border-border/70 bg-muted/20 p-3 text-[11px] leading-relaxed text-muted-foreground">
                      {selectedPlugin.manifest.rules.appendSystemPrompt}
                    </p>
                  </div>
                ) : null}

                {selectedPlugin.source === "custom" && selectedPlugin.id ? (
                  <div className="flex justify-end border-t border-border/60 pt-3">
                    <button
                      type="button"
                      disabled={deletingId === selectedPlugin.id}
                      onClick={() => void handleDelete(selectedPlugin)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-destructive/30 px-3 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                    >
                      {deletingId === selectedPlugin.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="size-3.5" strokeWidth={1.5} />
                      )}
                      <span>Delete extension</span>
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Guided New Extension Modal */}
      <Dialog open={builderOpen} onOpenChange={setBuilderOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <div className="flex items-center justify-between gap-2 pr-6">
              <DialogTitle className="text-sm font-semibold">
                Create custom extension
              </DialogTitle>
              <button
                type="button"
                onClick={() => setAdvancedMode((v) => !v)}
                className="text-[11px] text-muted-foreground hover:text-foreground"
              >
                {advancedMode ? "Simple form" : "Advanced JSON"}
              </button>
            </div>
            <DialogDescription className="text-xs text-muted-foreground">
              Add a reusable /slash command or always-on agent rule across all
              your chats.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateExtension} className="space-y-3.5">
            {advancedMode ? (
              <textarea
                rows={10}
                value={advancedJson}
                onChange={(e) => setAdvancedJson(e.target.value)}
                placeholder='{ "slug": "my-ext", "name": "My Extension", ... }'
                className="w-full rounded-lg border border-border/70 bg-background p-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
              />
            ) : (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      Name
                    </span>
                    <input
                      type="text"
                      value={builderName}
                      onChange={(e) => setBuilderName(e.target.value)}
                      placeholder="UI Polish Pass"
                      className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      Slash command{" "}
                      <span className="font-normal text-muted-foreground">
                        (optional)
                      </span>
                    </span>
                    <input
                      type="text"
                      value={builderCmdName}
                      onChange={(e) => setBuilderCmdName(e.target.value)}
                      placeholder="/polish-ui"
                      className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                    />
                  </label>
                </div>

                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Short description
                  </span>
                  <input
                    type="text"
                    value={builderDesc}
                    onChange={(e) => setBuilderDesc(e.target.value)}
                    placeholder="Audit spacing, contrast, and mobile layout before shipping"
                    className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                  />
                </label>

                {builderCmdName.trim() ? (
                  <label className="block space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      What should happen when you type /
                      {builderCmdName.trim().replace(/^\/+/, "")}?
                    </span>
                    <textarea
                      rows={3}
                      value={builderCmdPrompt}
                      onChange={(e) => setBuilderCmdPrompt(e.target.value)}
                      placeholder="Inspect the modified UI components on mobile and desktop viewports, fix spacing/contrast issues, and verify typecheck passes."
                      className="w-full rounded-lg border border-border/70 bg-background p-2.5 text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                    />
                  </label>
                ) : null}

                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Always-on agent rule{" "}
                    <span className="font-normal text-muted-foreground">
                      (optional)
                    </span>
                  </span>
                  <textarea
                    rows={2}
                    value={builderAlwaysRule}
                    onChange={(e) => setBuilderAlwaysRule(e.target.value)}
                    placeholder="Always check 375px mobile overflow and use 4px spacing increments."
                    className="w-full rounded-lg border border-border/70 bg-background p-2.5 text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                  />
                </label>
              </>
            )}

            {builderError ? (
              <p className="text-xs text-destructive">{builderError}</p>
            ) : null}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setBuilderOpen(false)}
                className="h-8 rounded-lg border border-border/70 px-3 text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : null}
                <span>Create extension</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
