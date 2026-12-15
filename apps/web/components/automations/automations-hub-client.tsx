"use client";

import {
  ArrowUpRight,
  Clock,
  Cpu,
  Mail,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ConnectedRepoItem } from "@/lib/github/repo-overview";

export interface AutomationScheduleConfig {
  intervalMinutes?: number;
  hour?: number;
  minute?: number;
  daysOfWeek?: number[];
  cronExpression?: string;
}

export interface SerializedAutomation {
  id: string;
  userId: string;
  name: string;
  description: string | null;
  prompt: string;
  scheduleType: "interval" | "daily" | "weekly" | "cron";
  scheduleConfig: AutomationScheduleConfig;
  timezone: string;
  executionMode: "sandbox_free" | "sandbox";
  repoOwner: string | null;
  repoName: string | null;
  repoBranch: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  maxSpendCentsPerRun: number | null;
  notifyEmailOn: "always" | "failures_only" | "never";
  status: "active" | "paused" | "auto_paused";
  schedulerRunId: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedAutomationRun {
  id: string;
  automationId: string;
  userId: string;
  sessionId: string | null;
  chatId: string | null;
  workflowRunId: string | null;
  triggerType: "scheduled" | "manual";
  executionMode: "sandbox_free" | "sandbox";
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "skipped_insufficient_credits";
  summary: string | null;
  errorMessage: string | null;
  costUsd: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

type AutomationsHubClientProps = {
  initialAutomations: SerializedAutomation[];
  initialRuns: SerializedAutomationRun[];
  connectedRepos: ConnectedRepoItem[];
};

const TEMPLATES = [
  {
    name: "Daily Industry & AI Briefing",
    description:
      "Research key stories, extract highlights, and produce a concise digest.",
    prompt:
      "Search the web and read relevant tech/AI RSS feeds for the most important developments in the past 24 hours. Use automation_memory to avoid repeating yesterday's stories, render a clean KPI summary diagram with diagram_render, and produce a concise executive briefing.",
    scheduleType: "daily" as const,
    scheduleConfig: { hour: 8, minute: 0 },
    executionMode: "sandbox_free" as const,
  },
  {
    name: "Weekly Metrics & Spreadsheet Export",
    description: "Compile KPIs and export an Excel workbook + summary chart.",
    prompt:
      "Compile this week's tracked metrics from automation_memory and web sources, run growth/trend calculations with finance_calc, render a KPI grid via diagram_render, and generate a downloadable .xlsx workbook using create_artifact.",
    scheduleType: "weekly" as const,
    scheduleConfig: { hour: 9, minute: 0, daysOfWeek: [1] },
    executionMode: "sandbox_free" as const,
  },
  {
    name: "Repository Health & PR Triage",
    description:
      "Inspect open PRs, issues, and recent commits without booting a sandbox.",
    prompt:
      "Use github_read to inspect open pull requests, stale branches, and recent issues in the selected repository. Summarize blockers, stale PRs needing review, and recommended next actions.",
    scheduleType: "daily" as const,
    scheduleConfig: { hour: 9, minute: 30 },
    executionMode: "sandbox_free" as const,
  },
];

const WEEKDAYS = [
  { id: 0, label: "Sun" },
  { id: 1, label: "Mon" },
  { id: 2, label: "Tue" },
  { id: 3, label: "Wed" },
  { id: 4, label: "Thu" },
  { id: 5, label: "Fri" },
  { id: 6, label: "Sat" },
];

function formatScheduleLabel(a: SerializedAutomation): string {
  const cfg = a.scheduleConfig ?? {};
  const pad = (n: number | undefined) => String(n ?? 0).padStart(2, "0");
  if (a.scheduleType === "interval") {
    const mins = cfg.intervalMinutes ?? 60;
    return mins % 60 === 0 ? `Every ${mins / 60}h` : `Every ${mins}m`;
  }
  if (a.scheduleType === "daily") {
    return `Daily at ${pad(cfg.hour)}:${pad(cfg.minute)} (${a.timezone})`;
  }
  if (a.scheduleType === "weekly") {
    const days = (cfg.daysOfWeek ?? [1])
      .map((d) => WEEKDAYS.find((w) => w.id === d)?.label ?? "")
      .filter(Boolean)
      .join(", ");
    return `Weekly (${days || "Mon"}) at ${pad(cfg.hour)}:${pad(cfg.minute)} (${a.timezone})`;
  }
  return `Cron: ${cfg.cronExpression ?? "0 9 * * *"} (${a.timezone})`;
}

function formatRelative(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const diffMs = d.getTime() - Date.now();
  const absMin = Math.round(Math.abs(diffMs) / 60_000);
  if (absMin < 1) return diffMs >= 0 ? "in <1m" : "just now";
  if (absMin < 60) return diffMs >= 0 ? `in ${absMin}m` : `${absMin}m ago`;
  const absHr = Math.round(absMin / 60);
  if (absHr < 48) return diffMs >= 0 ? `in ${absHr}h` : `${absHr}h ago`;
  return d.toLocaleDateString();
}

function StatusBadge({ status }: { status: string | null }) {
  const s = status ?? "idle";
  const tone =
    s === "succeeded" || s === "completed" || s === "active"
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
      : s === "running" || s === "queued"
        ? "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
        : s === "failed" ||
            s === "auto_paused" ||
            s === "skipped_insufficient_credits"
          ? "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400"
          : "border-border bg-muted/60 text-muted-foreground";
  return (
    <span
      className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium capitalize ${tone}`}
    >
      {s.replaceAll("_", " ")}
    </span>
  );
}

interface FormState {
  name: string;
  description: string;
  prompt: string;
  scheduleType: "interval" | "daily" | "weekly" | "cron";
  intervalMinutes: number;
  hour: number;
  minute: number;
  daysOfWeek: number[];
  cronExpression: string;
  timezone: string;
  executionMode: "sandbox_free" | "sandbox";
  repoFullName: string;
  maxSpendCentsPerRun: string;
  notifyEmailOn: "always" | "failures_only" | "never";
}

function defaultFormState(): FormState {
  const tz =
    typeof Intl !== "undefined"
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
      : "UTC";
  return {
    name: "",
    description: "",
    prompt: "",
    scheduleType: "daily",
    intervalMinutes: 60,
    hour: 9,
    minute: 0,
    daysOfWeek: [1, 3, 5],
    cronExpression: "0 9 * * 1-5",
    timezone: tz,
    executionMode: "sandbox_free",
    repoFullName: "",
    maxSpendCentsPerRun: "",
    notifyEmailOn: "always",
  };
}

export function AutomationsHubClient({
  initialAutomations,
  initialRuns,
  connectedRepos,
}: AutomationsHubClientProps) {
  const [automations, setAutomations] =
    useState<SerializedAutomation[]>(initialAutomations);
  const [runs, setRuns] = useState<SerializedAutomationRun[]>(initialRuns);
  const [activeTab, setActiveTab] = useState<"automations" | "runs">(
    "automations",
  );
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(defaultFormState);
  const [saving, setSaving] = useState(false);

  const automationNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of automations) map.set(a.id, a.name);
    return map;
  }, [automations]);

  const reload = useCallback(async () => {
    setRefreshing(true);
    setErrorBanner(null);
    try {
      const res = await fetch("/api/automations", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        automations: SerializedAutomation[];
        recentRuns: SerializedAutomationRun[];
      };
      setAutomations(json.automations ?? []);
      setRuns(json.recentRuns ?? []);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to load automations",
      );
    } finally {
      setRefreshing(false);
    }
  }, []);

  const openCreateDialog = useCallback(() => {
    setEditingId(null);
    setForm(defaultFormState());
    setDialogOpen(true);
  }, []);

  const openEditDialog = useCallback((a: SerializedAutomation) => {
    setEditingId(a.id);
    setForm({
      name: a.name,
      description: a.description ?? "",
      prompt: a.prompt,
      scheduleType: a.scheduleType,
      intervalMinutes: a.scheduleConfig?.intervalMinutes ?? 60,
      hour: a.scheduleConfig?.hour ?? 9,
      minute: a.scheduleConfig?.minute ?? 0,
      daysOfWeek: a.scheduleConfig?.daysOfWeek ?? [1],
      cronExpression: a.scheduleConfig?.cronExpression ?? "0 9 * * *",
      timezone: a.timezone || "UTC",
      executionMode: a.executionMode,
      repoFullName:
        a.repoOwner && a.repoName ? `${a.repoOwner}/${a.repoName}` : "",
      maxSpendCentsPerRun:
        a.maxSpendCentsPerRun != null ? String(a.maxSpendCentsPerRun) : "",
      notifyEmailOn: a.notifyEmailOn,
    });
    setDialogOpen(true);
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setErrorBanner(null);
    try {
      const [repoOwner, repoName] = form.repoFullName.includes("/")
        ? form.repoFullName.split("/")
        : [null, null];
      const scheduleConfig: AutomationScheduleConfig =
        form.scheduleType === "interval"
          ? {
              intervalMinutes: Math.max(15, Number(form.intervalMinutes) || 60),
            }
          : form.scheduleType === "daily"
            ? { hour: form.hour, minute: form.minute }
            : form.scheduleType === "weekly"
              ? {
                  hour: form.hour,
                  minute: form.minute,
                  daysOfWeek:
                    form.daysOfWeek.length > 0 ? form.daysOfWeek : [1],
                }
              : { cronExpression: form.cronExpression.trim() };

      const payload = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        prompt: form.prompt.trim(),
        scheduleType: form.scheduleType,
        scheduleConfig,
        timezone: form.timezone.trim() || "UTC",
        executionMode: form.executionMode,
        repoOwner,
        repoName,
        maxSpendCentsPerRun: form.maxSpendCentsPerRun.trim()
          ? Number.parseInt(form.maxSpendCentsPerRun.trim(), 10)
          : null,
        notifyEmailOn: form.notifyEmailOn,
      };

      const url = editingId
        ? `/api/automations/${editingId}`
        : "/api/automations";
      const method = editingId ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(
          json.error ?? `Failed to save automation (HTTP ${res.status})`,
        );
      }
      setDialogOpen(false);
      await reload();
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to save automation",
      );
    } finally {
      setSaving(false);
    }
  }, [editingId, form, reload]);

  const handleTogglePause = useCallback(
    async (a: SerializedAutomation) => {
      setBusyId(a.id);
      setErrorBanner(null);
      try {
        const nextStatus = a.status === "active" ? "paused" : "active";
        const res = await fetch(`/api/automations/${a.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: nextStatus }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await reload();
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to update automation",
        );
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  const handleRunNow = useCallback(
    async (a: SerializedAutomation) => {
      setBusyId(a.id);
      setErrorBanner(null);
      try {
        const res = await fetch(`/api/automations/${a.id}/run`, {
          method: "POST",
        });
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          throw new Error(
            json.error ?? `Failed to trigger run (HTTP ${res.status})`,
          );
        }
        setActiveTab("runs");
        await reload();
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to trigger automation",
        );
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  const handleDelete = useCallback(
    async (a: SerializedAutomation) => {
      setBusyId(a.id);
      setErrorBanner(null);
      try {
        const res = await fetch(`/api/automations/${a.id}`, {
          method: "DELETE",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await reload();
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to delete automation",
        );
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  const handleStopRun = useCallback(
    async (run: SerializedAutomationRun) => {
      setBusyId(run.id);
      setErrorBanner(null);
      try {
        const res = await fetch(
          `/api/automations/${run.automationId}/runs/${run.id}/stop`,
          { method: "POST" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await reload();
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to stop run",
        );
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-x-hidden bg-background">
      {/* Header */}
      <header className="border-b border-border/70 bg-background px-4 py-4 sm:px-6">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <Zap className="size-4 text-foreground" strokeWidth={1.7} />
              <h1 className="text-base font-semibold tracking-tight text-foreground">
                Automations
              </h1>
            </div>
            <p className="text-xs text-muted-foreground">
              Durable scheduled runs execute in isolated chats using your normal
              plan limits and email you when finished.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void reload()}
              disabled={refreshing}
              className="h-8 gap-1.5 text-xs"
            >
              <RefreshCw
                className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
                strokeWidth={1.6}
              />
              <span>Refresh</span>
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={openCreateDialog}
              className="h-8 gap-1.5 text-xs"
            >
              <Plus className="size-3.5" strokeWidth={1.7} />
              <span>New automation</span>
            </Button>
          </div>
        </div>
      </header>

      {/* Tabs */}
      <div className="border-b border-border/70 bg-background">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-1 px-4 sm:px-6">
          {(
            [
              {
                id: "automations",
                label: "Schedules",
                count: automations.length,
              },
              { id: "runs", label: "Run history", count: runs.length },
            ] as const
          ).map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`relative inline-flex h-10 cursor-pointer items-center gap-2 px-3 text-[13px] font-medium transition-colors ${
                  isActive
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{tab.label}</span>
                <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10.5px] leading-none tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
                {isActive ? (
                  <span className="absolute right-2 bottom-0 left-2 h-[2px] rounded-full bg-foreground" />
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* Body */}
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl space-y-4 px-4 py-5 sm:px-6">
          {errorBanner ? (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-600 dark:text-red-400">
              {errorBanner}
            </div>
          ) : null}

          {activeTab === "automations" ? (
            automations.length === 0 ? (
              <div className="rounded-xl border border-border/80 bg-card/30 px-6 py-10 text-center">
                <Zap
                  className="mx-auto size-5 text-muted-foreground"
                  strokeWidth={1.6}
                />
                <p className="mt-3 text-sm font-medium text-foreground">
                  No automations yet
                </p>
                <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                  Schedule recurring research, reports, spreadsheet exports, or
                  repository audits. Each run gets its own dedicated chat so
                  your main sidebar stays clean.
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={openCreateDialog}
                    className="h-8 gap-1.5 text-xs"
                  >
                    <Plus className="size-3.5" strokeWidth={1.7} />
                    <span>Create automation</span>
                  </Button>
                </div>
              </div>
            ) : (
              <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-card/30">
                {automations.map((a) => {
                  const isBusy = busyId === a.id;
                  return (
                    <div
                      key={a.id}
                      className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {a.name}
                          </span>
                          <StatusBadge status={a.status} />
                          <span className="inline-flex items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                            <Cpu className="size-3" strokeWidth={1.5} />
                            {a.executionMode === "sandbox_free"
                              ? "Sandbox-free"
                              : "Sandbox"}
                          </span>
                          {a.repoOwner && a.repoName ? (
                            <span className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                              {a.repoOwner}/{a.repoName}
                            </span>
                          ) : null}
                        </div>
                        {a.description ? (
                          <p className="line-clamp-1 text-xs text-muted-foreground">
                            {a.description}
                          </p>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-3" strokeWidth={1.6} />
                            {formatScheduleLabel(a)}
                          </span>
                          <span>Next: {formatRelative(a.nextRunAt)}</span>
                          <span>Last: {formatRelative(a.lastRunAt)}</span>
                          <span className="inline-flex items-center gap-1">
                            <Mail className="size-3" strokeWidth={1.6} />
                            Email: {a.notifyEmailOn.replace("_", " ")}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleRunNow(a)}
                          className="h-7 gap-1 px-2.5 text-xs"
                        >
                          <Play className="size-3" strokeWidth={1.7} />
                          <span>Run now</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleTogglePause(a)}
                          className="h-7 gap-1 px-2.5 text-xs"
                        >
                          {a.status === "active" ? (
                            <>
                              <Pause className="size-3" strokeWidth={1.7} />
                              <span>Pause</span>
                            </>
                          ) : (
                            <>
                              <Play className="size-3" strokeWidth={1.7} />
                              <span>Resume</span>
                            </>
                          )}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => openEditDialog(a)}
                          className="h-7 w-7 p-0"
                          title="Edit automation"
                        >
                          <Pencil className="size-3.5" strokeWidth={1.6} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleDelete(a)}
                          className="h-7 w-7 p-0 text-muted-foreground hover:text-red-500"
                          title="Delete automation"
                        >
                          <Trash2 className="size-3.5" strokeWidth={1.6} />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : runs.length === 0 ? (
            <div className="rounded-xl border border-border/80 bg-card/30 px-6 py-10 text-center text-xs text-muted-foreground">
              No automation runs recorded yet. Trigger an automation to inspect
              its isolated run chat here.
            </div>
          ) : (
            <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-card/30">
              {runs.map((run) => {
                const isActive =
                  run.status === "running" || run.status === "queued";
                const isBusy = busyId === run.id;
                return (
                  <div
                    key={run.id}
                    className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-xs font-medium text-foreground">
                          {automationNameById.get(run.automationId) ??
                            "Automation"}
                        </span>
                        <StatusBadge status={run.status} />
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                          {run.triggerType}
                        </span>
                        <span className="rounded bg-muted/60 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                          {run.executionMode === "sandbox_free"
                            ? "Sandbox-free"
                            : "Sandbox"}
                        </span>
                      </div>
                      {run.summary || run.errorMessage ? (
                        <p className="line-clamp-2 text-xs text-muted-foreground">
                          {run.errorMessage ?? run.summary}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                        <span>
                          Started{" "}
                          {formatRelative(run.startedAt ?? run.createdAt)}
                        </span>
                        {run.completedAt ? (
                          <span>
                            Finished {formatRelative(run.completedAt)}
                          </span>
                        ) : null}
                        {run.durationMs != null ? (
                          <span>{(run.durationMs / 1000).toFixed(1)}s</span>
                        ) : null}
                        {Number(run.costUsd) > 0 ? (
                          <span>Cost: ${Number(run.costUsd).toFixed(4)}</span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {isActive ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleStopRun(run)}
                          className="h-7 gap-1 px-2.5 text-xs text-red-600 hover:text-red-700 dark:text-red-400"
                        >
                          <Square className="size-3 fill-current" />
                          <span>Stop</span>
                        </Button>
                      ) : null}
                      {run.chatId ? (
                        <Link
                          href={`/chats/${run.chatId}`}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/70"
                        >
                          <span>Open chat</span>
                          <ArrowUpRight
                            className="size-3.5"
                            strokeWidth={1.6}
                          />
                        </Link>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>

      {/* Create / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-base">
              {editingId ? "Edit automation" : "Create automation"}
            </DialogTitle>
            <DialogDescription className="text-xs">
              Runs autonomously on Vercel Workflows using your normal chat plan
              limits. Results appear in an isolated chat and optionally email
              you.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2 text-xs">
            {!editingId ? (
              <div className="space-y-1.5">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Quick templates
                </span>
                <div className="grid gap-2 sm:grid-cols-3">
                  {TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.name}
                      type="button"
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          name: tpl.name,
                          description: tpl.description,
                          prompt: tpl.prompt,
                          scheduleType: tpl.scheduleType,
                          hour: tpl.scheduleConfig.hour ?? prev.hour,
                          minute: tpl.scheduleConfig.minute ?? prev.minute,
                          daysOfWeek:
                            "daysOfWeek" in tpl.scheduleConfig &&
                            tpl.scheduleConfig.daysOfWeek
                              ? tpl.scheduleConfig.daysOfWeek
                              : prev.daysOfWeek,
                          executionMode: tpl.executionMode,
                        }))
                      }
                      className="cursor-pointer rounded-lg border border-border/80 bg-muted/20 p-2.5 text-left transition-colors hover:bg-muted/50"
                    >
                      <div className="font-medium text-foreground">
                        {tpl.name}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                        {tpl.description}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="font-medium text-foreground">Name</span>
                <input
                  type="text"
                  value={form.name}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, name: e.target.value }))
                  }
                  placeholder="Daily AI & Markets Digest"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30"
                />
              </label>

              <label className="space-y-1">
                <span className="font-medium text-foreground">
                  Execution mode
                </span>
                <select
                  value={form.executionMode}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      executionMode: e.target.value as
                        | "sandbox_free"
                        | "sandbox",
                    }))
                  }
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground focus:outline-none"
                >
                  <option value="sandbox_free">
                    Sandbox-free (fast, zero sandbox cost)
                  </option>
                  <option value="sandbox">
                    Sandbox (bash, git, tests, builds)
                  </option>
                </select>
              </label>
            </div>

            <label className="block space-y-1">
              <span className="font-medium text-foreground">
                Prompt instructions
              </span>
              <textarea
                rows={4}
                value={form.prompt}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, prompt: e.target.value }))
                }
                placeholder="Describe what Entry should research, compute, verify, or generate on every run..."
                className="w-full rounded-md border border-border bg-background p-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30"
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1">
                <span className="font-medium text-foreground">Schedule</span>
                <select
                  value={form.scheduleType}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      scheduleType: e.target.value as FormState["scheduleType"],
                    }))
                  }
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="interval">Interval</option>
                  <option value="cron">Cron expression</option>
                </select>
              </label>

              {form.scheduleType === "interval" ? (
                <label className="space-y-1">
                  <span className="font-medium text-foreground">
                    Every (minutes, min 15)
                  </span>
                  <input
                    type="number"
                    min={15}
                    max={43200}
                    value={form.intervalMinutes}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        intervalMinutes: Number(e.target.value) || 60,
                      }))
                    }
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs"
                  />
                </label>
              ) : form.scheduleType === "cron" ? (
                <label className="space-y-1">
                  <span className="font-medium text-foreground">
                    Cron (5-field)
                  </span>
                  <input
                    type="text"
                    value={form.cronExpression}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        cronExpression: e.target.value,
                      }))
                    }
                    placeholder="0 9 * * 1-5"
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs"
                  />
                </label>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="font-medium text-foreground">Hour</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      value={form.hour}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          hour: Math.min(
                            23,
                            Math.max(0, Number(e.target.value) || 0),
                          ),
                        }))
                      }
                      className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-medium text-foreground">Min</span>
                    <input
                      type="number"
                      min={0}
                      max={59}
                      value={form.minute}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          minute: Math.min(
                            59,
                            Math.max(0, Number(e.target.value) || 0),
                          ),
                        }))
                      }
                      className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
                    />
                  </label>
                </div>
              )}

              <label className="space-y-1">
                <span className="font-medium text-foreground">Timezone</span>
                <input
                  type="text"
                  value={form.timezone}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, timezone: e.target.value }))
                  }
                  placeholder="UTC"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs"
                />
              </label>
            </div>

            {form.scheduleType === "weekly" ? (
              <div className="space-y-1">
                <span className="font-medium text-foreground">
                  Days of week
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {WEEKDAYS.map((d) => {
                    const active = form.daysOfWeek.includes(d.id);
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            daysOfWeek: active
                              ? prev.daysOfWeek.filter((x) => x !== d.id)
                              : [...prev.daysOfWeek, d.id].sort(),
                          }))
                        }
                        className={`h-7 cursor-pointer rounded-md border px-2.5 text-xs font-medium transition-colors ${
                          active
                            ? "border-foreground bg-foreground text-background"
                            : "border-border bg-background text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {d.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1">
                <span className="font-medium text-foreground">
                  Email notifications
                </span>
                <select
                  value={form.notifyEmailOn}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      notifyEmailOn: e.target
                        .value as FormState["notifyEmailOn"],
                    }))
                  }
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
                >
                  <option value="always">Always email summary</option>
                  <option value="failures_only">Failures only</option>
                  <option value="never">Never</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="font-medium text-foreground">
                  Optional repo
                </span>
                <select
                  value={form.repoFullName}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      repoFullName: e.target.value,
                    }))
                  }
                  className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
                >
                  <option value="">None</option>
                  {connectedRepos.map((r) => (
                    <option key={r.fullName} value={r.fullName}>
                      {r.fullName}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1">
                <span className="font-medium text-foreground">
                  Max cents / run
                </span>
                <input
                  type="number"
                  min={1}
                  max={5000}
                  value={form.maxSpendCentsPerRun}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      maxSpendCentsPerRun: e.target.value,
                    }))
                  }
                  placeholder="Optional"
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs"
                />
              </label>
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || !form.name.trim() || !form.prompt.trim()}
              onClick={() => void handleSave()}
            >
              {saving
                ? "Saving..."
                : editingId
                  ? "Save changes"
                  : "Create automation"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
