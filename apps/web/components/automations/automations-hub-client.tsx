"use client";

import type { ManagedFeatureAccess } from "@/lib/billing/managed-feature-access";

import {
  ArrowUpRight,
  CalendarClock,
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
} from "lucide-react";
import Link from "next/link";
import { useCallback, useMemo, useState, useEffect } from "react";
import { useModelOptions } from "@/hooks/use-model-options";
import {
  estimateScheduledModelBudget,
  parseOptionalRunBudget,
} from "@/lib/automations/budget-preview";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CRON_PRESETS,
  describeCronExpression,
  previewCronSchedule,
} from "@/lib/automations/cron-human";
import { isValidTimezone } from "@/lib/automations/schedule";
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
  initialAccess: ManagedFeatureAccess;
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

const EASE = "ease-[cubic-bezier(0.22,1,0.36,1)]";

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
  const expr = cfg.cronExpression ?? "0 9 * * *";
  return (
    describeCronExpression(expr, a.timezone) ?? `Cron: ${expr} (${a.timezone})`
  );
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

// Quiet status readout: a 6px dot + label. One accent (amber) for
// in-flight work; red is reserved for failures. No tinted pill chrome.
function statusDotClass(status: string | null = "idle"): string {
  const s = status;
  if (s === "succeeded" || s === "completed" || s === "active")
    return "bg-emerald-500 ring-1 ring-emerald-500/30";
  if (s === "running" || s === "queued") return "bg-amber-500";
  if (
    s === "failed" ||
    s === "auto_paused" ||
    s === "skipped_insufficient_credits"
  )
    return "bg-red-500";
  return "bg-muted-foreground/40";
}

function statusLabel(status: string | null = "idle"): string {
  const s: string = status ?? "idle";
  if (s === "auto_paused") return "Auto-paused";
  if (s === "skipped_insufficient_credits") return "Skipped · no credits";
  return s.charAt(0).toUpperCase() + s.slice(1).replaceAll("_", " ");
}

function isFailureStatus(status: string | null = "idle"): boolean {
  return (
    status === "failed" ||
    status === "auto_paused" ||
    status === "skipped_insufficient_credits"
  );
}

function StatusReadout({ status }: { status: string | null }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-xs font-medium ${
        isFailureStatus(status)
          ? "text-red-600 dark:text-red-400"
          : "text-foreground"
      }`}
    >
      <span
        className={`size-1.5 shrink-0 rounded-full ${statusDotClass(status)}`}
        aria-hidden
      />
      {statusLabel(status)}
    </span>
  );
}

function fmtDuration(ms: number | null): string | null {
  if (ms == null || ms < 0) return null;
  if (ms < 1000) return `${ms}ms`;
  // Round before choosing the unit so 59_950ms becomes "1m" (not "60.0s")
  // and 3_599_999ms becomes "1h" (not "60m").
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s === 0 ? `${m}m` : `${m}m ${s}s`;
  }
  const totalMin = Math.round(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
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
  modelId: string;
  reasoningEffort: string;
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
    maxSpendCentsPerRun: "10",
    modelId: "",
    reasoningEffort: "",
    notifyEmailOn: "always",
  };
}

// Field chrome shared by every input: one height, one border, one focus ring.
const fieldClass =
  "h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] placeholder:text-muted-foreground/60 focus:border-foreground/30 focus:outline-none focus-visible:ring-1 focus-visible:ring-foreground/40";

export function AutomationsHubClient({
  initialAutomations,
  initialRuns,
  connectedRepos,
  initialAccess,
}: AutomationsHubClientProps) {
  const [access, setAccess] = useState(initialAccess);
  const [automations, setAutomations] =
    useState<SerializedAutomation[]>(initialAutomations);
  const [runs, setRuns] = useState<SerializedAutomationRun[]>(initialRuns);
  const [activeTab, setActiveTab] = useState<"automations" | "runs">(
    "automations",
  );
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SerializedAutomation | null>(
    null,
  );
  const [deleteName, setDeleteName] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const { modelOptions } = useModelOptions();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(defaultFormState);
  const [debouncedCron, setDebouncedCron] = useState(form.cronExpression);
  useEffect(() => {
    if (form.scheduleType !== "cron") {
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedCron(form.cronExpression);
    }, 180);
    return () => clearTimeout(timer);
  }, [form.scheduleType, form.cronExpression]);
  // A minute tick so the "Next runs" preview rolls forward while the dialog
  // stays open instead of showing runs whose time has already passed. Refresh
  // immediately on open so a dialog opened long after mount never computes
  // from a stale timestamp.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!dialogOpen) {
      return;
    }
    const timer = setInterval(() => setNowTick(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [dialogOpen]);
  const cronPreview = useMemo(() => {
    if (form.scheduleType !== "cron") {
      return null;
    }
    // Pass the raw timezone: previewCronSchedule returns an explicit
    // invalid-timezone error, matching what saving will reject. Silently
    // previewing in UTC would mislead the user.
    return previewCronSchedule(
      debouncedCron,
      form.timezone,
      3,
      new Date(nowTick),
    );
  }, [form.scheduleType, form.timezone, debouncedCron, nowTick]);
  const [saving, setSaving] = useState(false);
  const runBudget = parseOptionalRunBudget(form.maxSpendCentsPerRun);
  const budgetPreview = estimateScheduledModelBudget({
    type: form.scheduleType,
    schedule: {
      intervalMinutes: form.intervalMinutes,
      daysOfWeek: form.daysOfWeek,
    },
    centsPerRun: runBudget ?? null,
  });
  const selectedModel = modelOptions.find((model) => model.id === form.modelId);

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
        access: ManagedFeatureAccess;
      };
      if (json.access) setAccess(json.access);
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

  const hasActiveRuns = runs.some(
    (run) => run.status === "queued" || run.status === "running",
  );
  useEffect(() => {
    if (!hasActiveRuns || dialogOpen || deleteTarget) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState === "visible") await reload();
      if (!stopped) timer = setTimeout(tick, 15000);
    };
    timer = setTimeout(tick, 15000);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [hasActiveRuns, dialogOpen, deleteTarget, reload]);

  const openCreateDialog = useCallback(() => {
    setDialogError(null);
    setEditingId(null);
    const next = defaultFormState();
    setForm(next);
    // Sync the debounced cron immediately so the preview never shows the
    // previous automation's expression while the 180ms debounce catches up.
    setDebouncedCron(next.cronExpression);
    setNowTick(Date.now());
    setDialogOpen(true);
  }, []);

  const openEditDialog = useCallback((a: SerializedAutomation) => {
    setDialogError(null);
    setEditingId(a.id);
    const next = {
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
      modelId: a.modelId ?? "",
      reasoningEffort: a.reasoningEffort ?? "",
      notifyEmailOn: a.notifyEmailOn,
    };
    setForm(next);
    setDebouncedCron(next.cronExpression);
    setNowTick(Date.now());
    setDialogOpen(true);
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setErrorBanner(null);
    setDialogError(null);
    try {
      const budget = parseOptionalRunBudget(form.maxSpendCentsPerRun);
      if (budget === undefined)
        throw new Error(
          "Enter a whole number from 1 to 5000 cents, or leave blank for no separate cap.",
        );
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
        maxSpendCentsPerRun: budget,
        modelId: form.modelId || null,
        reasoningEffort: form.reasoningEffort || null,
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
        throw new Error(json.error ?? `Failed to save (HTTP ${res.status})`);
      }
      setDialogOpen(false);
      await reload();
    } catch (err) {
      setDialogError(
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
          throw new Error(json.error ?? `Failed to start (HTTP ${res.status})`);
        }
        setActiveTab("runs");
        await reload();
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to start run",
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
      setDialogError(null);
      try {
        const res = await fetch(`/api/automations/${a.id}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmName: a.name }),
        });
        const result = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        if (!res.ok) throw new Error(result?.error ?? `HTTP ${res.status}`);
        setDeleteTarget(null);
        setDeleteName("");
        await reload();
      } catch (err) {
        setDialogError(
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
        setErrorBanner(err instanceof Error ? err.message : "Failed to stop");
      } finally {
        setBusyId(null);
      }
    },
    [reload],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-x-hidden bg-background">
      {/* Header */}
      <header className="border-b border-border px-4 py-4 sm:px-6">
        <div className="mx-auto flex w-full max-w-4xl flex-wrap items-end justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-base font-medium text-foreground">
              Automations
            </h1>
            <p className="text-xs text-muted-foreground">
              Recurring tasks that run on a schedule, each in its own chat.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void reload()}
              disabled={refreshing}
              aria-label="Refresh automations"
              title="Refresh"
              className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
            >
              <RefreshCw
                className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
                strokeWidth={1.5}
              />
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={openCreateDialog}
              disabled={!access.allowed}
              className="h-8 gap-1.5 rounded-lg px-3 text-xs"
            >
              <Plus className="size-3.5" strokeWidth={1.5} />
              <span>New automation</span>
            </Button>
          </div>
        </div>
      </header>

      {!access.allowed ? (
        <div
          role="status"
          className="mx-auto w-full max-w-4xl px-4 py-3 text-xs text-muted-foreground"
        >
          {access.reason}{" "}
          {access.code === "PLAN_UPGRADE_REQUIRED" ? (
            <Link href="/pricing" className="font-medium underline">
              View plans
            </Link>
          ) : null}
        </div>
      ) : null}
      {/* Tabs */}
      <div className="border-b border-border">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-5 px-4 sm:px-6">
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
                className={`relative inline-flex h-10 cursor-pointer items-center gap-1.5 text-xs font-medium transition-colors duration-150 ${EASE} ${
                  isActive
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {tab.count}
                </span>
                {isActive ? (
                  <span className="absolute right-0 bottom-0 left-0 h-px bg-foreground" />
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* Body */}
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-4 py-5 sm:px-6">
          {errorBanner ? (
            <div
              role="alert"
              className="mb-4 flex items-start gap-2 rounded-lg border border-red-500/25 bg-muted/40 px-3 py-2 text-xs text-red-600 dark:text-red-400"
            >
              <span
                className="mt-1.5 size-1.5 shrink-0 rounded-full bg-red-500"
                aria-hidden
              />
              <span>{errorBanner}</span>
            </div>
          ) : null}

          {activeTab === "automations" ? (
            automations.length === 0 ? (
              <div className="rounded-xl border border-border bg-card px-6 py-12 text-center">
                <CalendarClock
                  className="mx-auto size-5 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <p className="mt-3 text-sm font-medium text-foreground">
                  No automations yet
                </p>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
                  Schedule recurring research, reports, or repository audits.
                  Each run gets its own chat.
                </p>
                <Button
                  type="button"
                  size="sm"
                  onClick={openCreateDialog}
                  disabled={!access.allowed}
                  className="mt-4 h-8 gap-1.5 rounded-lg px-3 text-xs"
                >
                  <Plus className="size-3.5" strokeWidth={1.5} />
                  <span>Create automation</span>
                </Button>
              </div>
            ) : (
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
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
                          <StatusReadout status={a.status} />
                        </div>
                        {a.description ? (
                          <p className="line-clamp-1 text-xs text-muted-foreground">
                            {a.description}
                          </p>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-3" strokeWidth={1.5} />
                            <span className="tabular-nums">
                              {formatScheduleLabel(a)}
                            </span>
                          </span>
                          <span className="tabular-nums">
                            Next {formatRelative(a.nextRunAt)}
                          </span>
                          <span className="tabular-nums">
                            Last {formatRelative(a.lastRunAt)}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <Mail className="size-3" strokeWidth={1.5} />
                            {a.notifyEmailOn === "always"
                              ? "Email on"
                              : a.notifyEmailOn === "failures_only"
                                ? "Email on failure"
                                : "No email"}
                          </span>
                          {a.repoOwner && a.repoName ? (
                            <span className="font-mono">
                              {a.repoOwner}/{a.repoName}
                            </span>
                          ) : null}
                          <span className="inline-flex items-center gap-1">
                            <Cpu className="size-3" strokeWidth={1.5} />
                            {a.executionMode === "sandbox_free"
                              ? "No VM · AI credits"
                              : "VM + AI credits"}
                          </span>
                          <span>
                            {a.maxSpendCentsPerRun
                              ? `Model cap $${(a.maxSpendCentsPerRun / 100).toFixed(2)}/run`
                              : "No separate model cap"}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={
                            !access.allowed ||
                            isBusy ||
                            runs.some(
                              (run) =>
                                run.automationId === a.id &&
                                (run.status === "queued" ||
                                  run.status === "running"),
                            )
                          }
                          onClick={() => void handleRunNow(a)}
                          className="h-7 gap-1 rounded-lg px-2.5 text-xs"
                        >
                          <Play className="size-3" strokeWidth={1.5} />
                          <span>Run now</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={
                            isBusy || (!access.allowed && a.status !== "active")
                          }
                          onClick={() => void handleTogglePause(a)}
                          className="h-7 gap-1 rounded-lg px-2.5 text-xs"
                        >
                          {a.status === "active" ? (
                            <>
                              <Pause className="size-3" strokeWidth={1.5} />
                              <span>Pause</span>
                            </>
                          ) : (
                            <>
                              <Play className="size-3" strokeWidth={1.5} />
                              <span>Resume</span>
                            </>
                          )}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={
                            isBusy || (!access.allowed && a.status === "active")
                          }
                          onClick={() => openEditDialog(a)}
                          className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
                          title="Edit automation"
                          aria-label="Edit automation"
                        >
                          <Pencil className="size-3.5" strokeWidth={1.5} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={
                            isBusy ||
                            a.status === "active" ||
                            runs.some(
                              (run) =>
                                run.automationId === a.id &&
                                (run.status === "queued" ||
                                  run.status === "running"),
                            )
                          }
                          onClick={() => {
                            setDeleteTarget(a);
                            setDeleteName("");
                            setDialogError(null);
                          }}
                          className="h-7 w-7 p-0 text-muted-foreground hover:text-red-500"
                          title={
                            a.status === "active"
                              ? "Pause before deleting"
                              : "Delete automation"
                          }
                          aria-label={
                            a.status === "active"
                              ? "Pause before deleting automation"
                              : "Delete automation"
                          }
                        >
                          <Trash2 className="size-3.5" strokeWidth={1.5} />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : runs.length === 0 ? (
            <div className="rounded-xl border border-border bg-card px-6 py-12 text-center text-xs text-muted-foreground">
              No runs yet. Trigger an automation to see its chat here.
            </div>
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {runs.map((run) => {
                const isActive =
                  run.status === "running" || run.status === "queued";
                const isBusy = busyId === run.id;
                const duration = fmtDuration(run.durationMs);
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
                        <StatusReadout status={run.status} />
                        <span className="text-[11px] text-muted-foreground">
                          {run.triggerType === "manual"
                            ? "Manual"
                            : "Scheduled"}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {run.executionMode === "sandbox_free"
                            ? "Sandbox-free"
                            : "Sandbox"}
                        </span>
                      </div>
                      {run.summary || run.errorMessage ? (
                        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {run.errorMessage ?? run.summary}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-x-3 text-[11px] tabular-nums text-muted-foreground">
                        <span>
                          Started{" "}
                          {formatRelative(run.startedAt ?? run.createdAt)}
                        </span>
                        {run.completedAt ? (
                          <span>
                            Finished {formatRelative(run.completedAt)}
                          </span>
                        ) : null}
                        {duration ? <span>{duration}</span> : null}
                        {Number(run.costUsd) > 0 ? (
                          <span>${Number(run.costUsd).toFixed(4)}</span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {isActive ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleStopRun(run)}
                          className="h-7 gap-1 rounded-lg px-2.5 text-xs text-red-600 hover:text-red-700 dark:text-red-400"
                        >
                          <Square className="size-3 fill-current" />
                          <span>Stop</span>
                        </Button>
                      ) : null}
                      {run.chatId ? (
                        <Link
                          href={`/chats/${run.chatId}`}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/60"
                        >
                          <span>Open chat</span>
                          <ArrowUpRight
                            className="size-3.5"
                            strokeWidth={1.5}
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

      {deleteTarget ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && busyId !== deleteTarget.id) setDeleteTarget(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete {deleteTarget.name}?</DialogTitle>
              <DialogDescription>
                This permanently deletes the schedule, its stored automation
                memory and run history. Pause instead if you may need it later.
              </DialogDescription>
            </DialogHeader>
            <label className="space-y-1 text-sm">
              <span>Type the automation name to confirm</span>
              <input
                className={fieldClass}
                value={deleteName}
                onChange={(e) => setDeleteName(e.target.value)}
              />
            </label>
            {dialogError ? (
              <p role="alert" className="text-sm text-destructive">
                {dialogError}
              </p>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busyId === deleteTarget.id}
                onClick={() => setDeleteTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={
                  busyId === deleteTarget.id || deleteName !== deleteTarget.name
                }
                onClick={() => void handleDelete(deleteTarget)}
              >
                Delete permanently
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {/* Create / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto rounded-xl">
          <DialogHeader>
            <DialogTitle className="text-base font-medium">
              {editingId ? "Edit automation" : "Create automation"}
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Every run uses model credits and your plan limits. VM mode may
              also consume workspace time. Each run gets its own chat.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2 text-xs">
            {!editingId ? (
              <div className="space-y-1.5">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Templates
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
                      className="cursor-pointer rounded-lg border border-border bg-card p-3 text-left transition-colors duration-150 hover:bg-muted/50"
                    >
                      <div className="text-xs font-medium text-foreground">
                        {tpl.name}
                      </div>
                      <div className="mt-1 line-clamp-2 text-[11px] leading-4 text-muted-foreground">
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
                  placeholder="Daily AI & markets digest"
                  className={fieldClass}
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
                  className={fieldClass}
                >
                  <option value="sandbox_free">No VM (model credits)</option>
                  <option value="sandbox">VM (model credits + compute)</option>
                </select>
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="font-medium">Model</span>
                <select
                  className={fieldClass}
                  value={form.modelId}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      modelId: e.target.value,
                      reasoningEffort: "",
                    }))
                  }
                >
                  <option value="">Use account default</option>
                  {form.modelId &&
                  !modelOptions.some((m) => m.id === form.modelId) ? (
                    <option value={form.modelId}>{form.modelId} (saved)</option>
                  ) : null}
                  {modelOptions.map((m) => (
                    <option value={m.id} key={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="font-medium">Reasoning effort</span>
                <select
                  className={fieldClass}
                  value={form.reasoningEffort}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      reasoningEffort: e.target.value,
                    }))
                  }
                >
                  <option value="">Model default</option>
                  {form.reasoningEffort &&
                  !selectedModel?.reasoningEffortLevels?.some(
                    (level) => level.value === form.reasoningEffort,
                  ) ? (
                    <option value={form.reasoningEffort}>
                      {form.reasoningEffort} (saved)
                    </option>
                  ) : null}
                  {selectedModel?.reasoningEffortLevels?.map((level) => (
                    <option key={level.value} value={level.value}>
                      {level.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block space-y-1">
              <span className="font-medium text-foreground">Prompt</span>
              <textarea
                rows={4}
                value={form.prompt}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, prompt: e.target.value }))
                }
                placeholder="What should Entry do on every run?"
                className="w-full rounded-lg border border-border bg-background p-2.5 text-xs leading-relaxed text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] placeholder:text-muted-foreground/60 focus:border-foreground/30 focus:outline-none focus-visible:ring-1 focus-visible:ring-foreground/40"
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
                  className={fieldClass}
                >
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="interval">Interval</option>
                  <option value="cron">Custom (Cron)</option>
                </select>
              </label>

              {form.scheduleType === "interval" ? (
                <label className="space-y-1">
                  <span className="font-medium text-foreground">
                    Every (min 15)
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
                    className={fieldClass}
                  />
                </label>
              ) : form.scheduleType === "cron" ? (
                <label className="space-y-1">
                  <span className="font-medium text-foreground">Cron</span>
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
                    className={`${fieldClass} font-mono`}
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
                      className={`${fieldClass} tabular-nums`}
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
                      className={`${fieldClass} tabular-nums`}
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
                  className={fieldClass}
                />
              </label>
            </div>

            {form.scheduleType === "cron" && cronPreview ? (
              <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      Plain-English summary
                    </span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      min · hour · day · month · weekday
                    </span>
                  </div>
                  {cronPreview.ok ? (
                    <p className="text-xs font-medium text-foreground">
                      {cronPreview.summary}
                    </p>
                  ) : (
                    <p className="text-xs font-medium text-destructive">
                      {cronPreview.error}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    Quick presets
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {CRON_PRESETS.map((preset) => {
                      const active =
                        form.cronExpression.trim() === preset.expression;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() =>
                            setForm((prev) => ({
                              ...prev,
                              cronExpression: preset.expression,
                            }))
                          }
                          title={`${preset.label} (${preset.expression})`}
                          className={`h-6 cursor-pointer rounded-md border px-2 text-[11px] font-medium transition-colors duration-150 ${
                            active
                              ? "border-foreground bg-foreground text-background"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {preset.shortLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-5 gap-1.5">
                  {cronPreview.fields.map((field) => (
                    <div
                      key={field.key}
                      className={`rounded-md border px-2 py-1.5 ${
                        field.valid
                          ? "border-border/80 bg-background"
                          : "border-destructive/50 bg-destructive/5"
                      }`}
                    >
                      <div className="text-[10px] font-medium text-muted-foreground">
                        {field.label}
                      </div>
                      <div className="font-mono text-xs font-semibold text-foreground">
                        {field.token}
                      </div>
                      <div
                        className="truncate text-[10px] text-muted-foreground"
                        title={`${field.meaning} (${field.rangeHint})`}
                      >
                        {field.meaning}
                      </div>
                    </div>
                  ))}
                </div>

                {cronPreview.ok && cronPreview.nextRuns.length > 0 ? (
                  <div className="space-y-1 border-t border-border/60 pt-2">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      Next {cronPreview.nextRuns.length} runs ({form.timezone})
                    </span>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-foreground/85">
                      {cronPreview.nextRuns.map((runDate) => (
                        <span key={runDate.toISOString()}>
                          {new Intl.DateTimeFormat("en-US", {
                            weekday: "short",
                            month: "short",
                            day: "numeric",
                            hour: "numeric",
                            minute: "2-digit",
                            timeZone: isValidTimezone(form.timezone)
                              ? form.timezone
                              : "UTC",
                          }).format(runDate)}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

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
                        className={`h-7 cursor-pointer rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 ${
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
                <span className="font-medium text-foreground">Email</span>
                <select
                  value={form.notifyEmailOn}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      notifyEmailOn: e.target
                        .value as FormState["notifyEmailOn"],
                    }))
                  }
                  className={fieldClass}
                >
                  <option value="always">On every run</option>
                  <option value="failures_only">On failure</option>
                  <option value="never">Never</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="font-medium text-foreground">Repo</span>
                <select
                  value={form.repoFullName}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      repoFullName: e.target.value,
                    }))
                  }
                  className={fieldClass}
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
                  Model spend target (USD cents / run)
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
                  placeholder="No separate cap"
                  className={fieldClass}
                />
                <p className="text-muted-foreground">
                  {runBudget === undefined
                    ? "Enter 1–5000 whole cents."
                    : runBudget === null
                      ? "No separate model cap; plan limits still apply."
                      : `$${(runBudget / 100).toFixed(2)} model spend target per run.`}
                </p>
              </label>
            </div>
            <div className="rounded-lg border p-3 text-sm">
              {budgetPreview ? (
                <p>
                  At the target, up to roughly {budgetPreview.runs} scheduled
                  runs in 30 days:{" "}
                  <strong>${(budgetPreview.cents / 100).toFixed(2)}</strong> in
                  model credits.
                </p>
              ) : (
                <p>
                  {runBudget && form.scheduleType === "cron"
                    ? "Cron frequency varies; use the next-run preview to estimate your monthly model budget."
                    : "A monthly cost estimate needs a valid per-run model target."}
                </p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                Manual runs and VM usage are separate. Actual model spend
                depends on task and provider; this estimate is not an invoice or
                all-in spending guarantee.
              </p>
            </div>
            {dialogError ? (
              <p role="alert" className="text-sm text-destructive">
                {dialogError}
              </p>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setDialogOpen(false)}
              className="h-8 rounded-lg text-xs"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={
                saving ||
                !form.name.trim() ||
                !form.prompt.trim() ||
                runBudget === undefined
              }
              onClick={() => void handleSave()}
              className="h-8 rounded-lg text-xs"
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
