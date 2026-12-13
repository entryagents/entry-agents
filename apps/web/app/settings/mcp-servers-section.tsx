"use client";

import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  FileJson,
  Globe,
  Loader2,
  Pencil,
  Play,
  Plus,
  Radio,
  Search,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { ToolkitBrandIcon } from "@/components/toolkit-icons";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  type McpServerSummary,
  type McpTestResult,
  type McpTransportType,
  useMcpServers,
} from "@/hooks/use-mcp-servers";
import { useUserSecrets } from "@/hooks/use-user-secrets";
import { MCP_QUICK_PRESETS, type McpQuickPreset } from "./mcp-presets";
import { McpServerModal } from "./mcp-server-modal";

const TRANSPORT_LABEL: Record<
  McpTransportType,
  { label: string; icon: typeof Globe }
> = {
  http: { label: "HTTP", icon: Globe },
  sse: { label: "SSE", icon: Radio },
  stdio: { label: "Stdio", icon: Terminal },
};

export function McpServersSectionSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-9 w-full max-w-xs rounded-lg" />
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-[72px] bg-background" />
        ))}
      </div>
    </div>
  );
}

export function McpServersSection() {
  const {
    servers,
    loading,
    error,
    createServer,
    updateServer,
    deleteServer,
    testServer,
  } = useMcpServers();
  const { secrets, createSecret } = useUserSecrets();

  const [modalOpen, setModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<"custom" | "json" | "preset">(
    "custom",
  );
  const [editingServer, setEditingServer] = useState<McpServerSummary | null>(
    null,
  );
  const [selectedPreset, setSelectedPreset] = useState<McpQuickPreset | null>(
    null,
  );

  const [search, setSearch] = useState("");
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [testingIds, setTestingIds] = useState<Set<string>>(new Set());
  const [testResults, setTestResults] = useState<Record<string, McpTestResult>>(
    {},
  );
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  const installedNames = useMemo(
    () => new Set(servers.map((s) => s.name.toLowerCase())),
    [servers],
  );

  const filteredPresets = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return MCP_QUICK_PRESETS;
    return MCP_QUICK_PRESETS.filter(
      (p) =>
        p.label.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q),
    );
  }, [search]);

  const handleToggle = async (server: McpServerSummary, enabled: boolean) => {
    setBusyIds((prev) => new Set(prev).add(server.id));
    try {
      await updateServer(server.id, { enabled });
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(server.id);
        return next;
      });
    }
  };

  const handleDelete = async (id: string) => {
    setBusyIds((prev) => new Set(prev).add(id));
    try {
      await deleteServer(id);
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const handleTest = async (server: McpServerSummary) => {
    setTestingIds((prev) => new Set(prev).add(server.id));
    try {
      const result = await testServer(server.id);
      setTestResults((prev) => ({ ...prev, [server.id]: result }));
      if (result.ok && result.tools.length > 0) {
        setExpandedIds((prev) => new Set(prev).add(server.id));
      }
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev);
        next.delete(server.id);
        return next;
      });
    }
  };

  const handleQuickPresetClick = async (preset: McpQuickPreset) => {
    // Zero-auth presets (Context7, DeepWiki, Playwright) install in 1 click.
    if (!preset.secret) {
      setBusyIds((prev) => new Set(prev).add(preset.id));
      try {
        const created = await createServer(preset.config);
        void handleTest(created);
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(preset.id);
          return next;
        });
      }
      return;
    }

    setEditingServer(null);
    setSelectedPreset(preset);
    setModalMode("preset");
    setModalOpen(true);
  };

  if (loading) {
    return <McpServersSectionSkeleton />;
  }

  return (
    <div className="space-y-6">
      {error ? (
        <p className="text-xs text-destructive">Failed to load MCP servers</p>
      ) : null}

      {/* Top Action Bar */}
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
            placeholder="Search MCP directory…"
            className="h-9 w-full rounded-lg border border-border/70 bg-background pl-9 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground/40 focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setEditingServer(null);
              setSelectedPreset(null);
              setModalMode("json");
              setModalOpen(true);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <FileJson className="size-3.5" strokeWidth={1.5} />
            <span>Paste mcp.json</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setEditingServer(null);
              setSelectedPreset(null);
              setModalMode("custom");
              setModalOpen(true);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90"
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
            <span>Custom server</span>
          </button>
        </div>
      </div>

      {/* Connected MCP Servers */}
      {servers.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-medium text-foreground">
              Configured servers
            </h2>
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {servers.filter((s) => s.enabled).length} / {servers.length}{" "}
              active
            </span>
          </div>

          <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-background">
            {servers.map((server) => {
              const meta = TRANSPORT_LABEL[server.transport];
              const TransportIcon = meta.icon;
              const isBusy = busyIds.has(server.id);
              const isTesting = testingIds.has(server.id);
              const testResult = testResults[server.id];
              const tools = testResult?.tools ?? server.cachedTools ?? [];
              const toolCount =
                testResult?.tools.length ??
                server.lastToolCount ??
                tools.length;
              const isExpanded = expandedIds.has(server.id);
              const errMsg =
                testResult && !testResult.ok
                  ? testResult.error
                  : server.lastConnectionError;

              return (
                <div key={server.id} className="px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span
                        className={`size-2 shrink-0 rounded-full ${
                          !server.enabled
                            ? "bg-muted-foreground/40"
                            : errMsg
                              ? "bg-destructive"
                              : "bg-emerald-500"
                        }`}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-medium text-foreground">
                            {server.name}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            <TransportIcon
                              className="size-2.5"
                              strokeWidth={1.5}
                            />
                            {meta.label}
                          </span>
                          {toolCount > 0 ? (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(server.id))
                                    next.delete(server.id);
                                  else next.add(server.id);
                                  return next;
                                })
                              }
                              className="inline-flex items-center gap-1 rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-blue-700 hover:bg-blue-500/20 dark:bg-sky-400/12 dark:text-sky-300"
                            >
                              <Wrench className="size-2.5" strokeWidth={1.5} />
                              <span>{toolCount} tools</span>
                              {isExpanded ? (
                                <ChevronUp className="size-2.5" />
                              ) : (
                                <ChevronDown className="size-2.5" />
                              )}
                            </button>
                          ) : null}
                          {testResult?.ok ? (
                            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                              {testResult.latencyMs}ms
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          {server.transport === "stdio"
                            ? `${server.command ?? ""} ${(server.args ?? []).join(" ")}`.trim()
                            : server.url}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isTesting || isBusy}
                        onClick={() => void handleTest(server)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                      >
                        {isTesting ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <Play className="size-3" strokeWidth={1.5} />
                        )}
                        <span>Test</span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Edit ${server.name}`}
                        onClick={() => {
                          setEditingServer(server);
                          setSelectedPreset(null);
                          setModalMode("custom");
                          setModalOpen(true);
                        }}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Pencil className="size-3.5" strokeWidth={1.5} />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${server.name}`}
                        disabled={isBusy}
                        onClick={() => void handleDelete(server.id)}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2 className="size-3.5" strokeWidth={1.5} />
                      </button>
                      <Switch
                        checked={server.enabled}
                        disabled={isBusy}
                        onCheckedChange={(checked) =>
                          void handleToggle(server, checked)
                        }
                        aria-label={`Toggle ${server.name}`}
                      />
                    </div>
                  </div>

                  {errMsg ? (
                    <div className="mt-2 flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-1.5 text-[11px] text-destructive">
                      <AlertTriangle
                        className="mt-0.5 size-3 shrink-0"
                        strokeWidth={1.5}
                      />
                      <span className="break-words">{errMsg}</span>
                    </div>
                  ) : null}

                  {isExpanded && tools.length > 0 ? (
                    <div className="mt-2.5 divide-y divide-border/40 rounded-lg border border-border/60 bg-muted/20">
                      {tools.slice(0, 20).map((tool) => (
                        <div
                          key={tool.name}
                          className="flex flex-col gap-0.5 px-3 py-2 text-[11px]"
                        >
                          <code className="font-mono font-medium text-foreground">
                            {tool.name}
                          </code>
                          {tool.description ? (
                            <span className="line-clamp-1 text-muted-foreground">
                              {tool.description}
                            </span>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 1-Click Official MCP Directory */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-medium text-foreground">
            Official MCP directory
          </h2>
          <span className="text-[11px] text-muted-foreground">
            Streamable HTTP & sandbox stdio
          </span>
        </div>

        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border/70 bg-border/60 md:grid-cols-2">
          {filteredPresets.map((preset) => {
            const isInstalled = installedNames.has(
              preset.config.name.toLowerCase(),
            );
            const isBusy = busyIds.has(preset.id);

            return (
              <div
                key={preset.id}
                className="flex items-center justify-between gap-3 bg-background px-4 py-3.5 transition-colors hover:bg-muted/20"
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card">
                    <ToolkitBrandIcon
                      slug={preset.config.name}
                      className="size-4"
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {preset.label}
                      </span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {preset.category}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {preset.description}
                    </p>
                  </div>
                </div>

                {isInstalled ? (
                  <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                    <Check className="size-3" strokeWidth={1.7} />
                    <span>Added</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleQuickPresetClick(preset)}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    {isBusy ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <Plus className="size-3" strokeWidth={1.5} />
                    )}
                    <span>Add</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <McpServerModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        initialMode={modalMode}
        editingServer={editingServer}
        selectedPreset={selectedPreset}
        secrets={secrets}
        onCreateServer={createServer}
        onUpdateServer={updateServer}
        onCreateSecret={createSecret}
      />
    </div>
  );
}
