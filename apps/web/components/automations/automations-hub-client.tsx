"use client";

import type { ManagedFeatureAccess } from "@/lib/billing/managed-feature-access";

import {
  ArrowUpRight,
  CalendarClock,
  Clock,
  ChevronDown,
  MoreHorizontal,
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
import { useCallback, useMemo, useState, useEffect, useRef } from "react";
import { useModelOptions } from "@/hooks/use-model-options";
import {
  estimateScheduledModelBudget,
  parseOptionalRunBudget,
} from "@/lib/automations/budget-preview";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ManagedHubNotice,
  ManagedRunStatus,
} from "@/components/managed/managed-hub-ui";
import {
  automationRowActions,
  formatManagedDuration,
} from "@/components/managed/managed-hub-model";
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { createLatestRefresh } from "./automation-hub-refresh";
import { useAutomationHubRefresh } from "./use-automation-hub-refresh";
import {
  rememberSchedulerOutcome,
  reconcileSchedulerOutcomes,
  scheduleNeedsRecovery,
} from "./automation-scheduler-status";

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
  "min-h-10 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] placeholder:text-muted-foreground/60 focus:border-foreground/30 focus:outline-none focus-visible:ring-1 focus-visible:ring-foreground/40";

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
  const [refreshError, setRefreshError] = useState(false);
  const [pendingSchedulerClaims, setPendingSchedulerClaims] = useState<
    ReadonlyMap<string, string | null>
  >(() => new Map());
  const [deleteTarget, setDeleteTarget] = useState<SerializedAutomation | null>(
    null,
  );
  const [deleteName, setDeleteName] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const { modelOptions } = useModelOptions();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const dialogReturnFocus = useRef<HTMLElement | null>(null);
  const newAutomationTrigger = useRef<HTMLButtonElement>(null);
  const rowActionRefs = useRef(new Map<string, HTMLButtonElement>());
  const schedulesTab = useRef<HTMLButtonElement>(null);
  const returnDialogFocus = (event: Event) => {
    event.preventDefault();
    const target = dialogReturnFocus.current;
    if (target?.isConnected) target.focus();
    else if (
      newAutomationTrigger.current &&
      !newAutomationTrigger.current.disabled
    )
      newAutomationTrigger.current.focus();
    else schedulesTab.current?.focus();
  };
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

  const refreshVersion = useRef(createLatestRefresh());
  useEffect(() => () => refreshVersion.current.invalidate(), []);
  const reload = useCallback(async () => {
    const isCurrent = refreshVersion.current.start();
    setRefreshing(true);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await fetch("/api/automations", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        automations: SerializedAutomation[];
        recentRuns: SerializedAutomationRun[];
        access: ManagedFeatureAccess;
      };
      if (!isCurrent()) return;
      if (json.access) setAccess(json.access);
      setAutomations(json.automations ?? []);
      setPendingSchedulerClaims((prior) =>
        reconcileSchedulerOutcomes(prior, json.automations ?? []),
      );
      setRuns(json.recentRuns ?? []);
      setRefreshError(false);
    } catch {
      if (isCurrent()) setRefreshError(true);
    } finally {
      clearTimeout(timeout);
      if (isCurrent()) setRefreshing(false);
    }
  }, []);

  const hasActiveRuns = runs.some(
    (run) => run.status === "queued" || run.status === "running",
  );
  useAutomationHubRefresh({
    enabled: !dialogOpen && !deleteTarget && !busyId && !saving,
    hasActiveRuns,
    schedules: automations,
    reload,
  });

  const openCreateDialog = useCallback(() => {
    if (!access.allowed) return;
    dialogReturnFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : newAutomationTrigger.current;
    setDialogError(null);
    setTemplatesOpen(false);
    setEditingId(null);
    const next = defaultFormState();
    setForm(next);
    // Sync the debounced cron immediately so the preview never shows the
    // previous automation's expression while the 180ms debounce catches up.
    setDebouncedCron(next.cronExpression);
    setNowTick(Date.now());
    setDialogOpen(true);
  }, [access.allowed]);

  const openEditDialog = useCallback((a: SerializedAutomation) => {
    dialogReturnFocus.current = rowActionRefs.current.get(a.id) ?? null;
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

  const editedAutomation = editingId
    ? automations.find((a) => a.id === editingId)
    : null;
  const saveAllowed = editingId
    ? Boolean(
        editedAutomation &&
        (access.allowed || editedAutomation.status !== "active"),
      )
    : access.allowed;
  const observeSchedulerSave = useCallback(
    (result: {
      automation?: SerializedAutomation;
      schedulerPending?: boolean;
    }) => {
      const automation = result.automation;
      if (!automation?.id) return;
      setAutomations((prior) =>
        prior.some((item) => item.id === automation.id)
          ? prior.map((item) => (item.id === automation.id ? automation : item))
          : [automation, ...prior],
      );
      setPendingSchedulerClaims((prior) =>
        rememberSchedulerOutcome(prior, automation, result.schedulerPending),
      );
    },
    [],
  );
  const handleSave = useCallback(async () => {
    if (!saveAllowed || saving) return;
    setSaving(true);
    setErrorBanner(null);
    setDialogError(null);
    try {
      const budget = parseOptionalRunBudget(form.maxSpendCentsPerRun);
      if (budget === undefined)
        throw new Error(
          "Enter a whole number from 1 to 5000 cents, or leave blank for no separate target.",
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
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        automation?: SerializedAutomation;
        schedulerPending?: boolean;
      };
      if (!res.ok) {
        throw new Error(json.error ?? `Failed to save (HTTP ${res.status})`);
      }
      observeSchedulerSave(json);
      setDialogOpen(false);
      await reload();
    } catch (err) {
      setDialogError(
        err instanceof Error ? err.message : "Failed to save automation",
      );
    } finally {
      setSaving(false);
    }
  }, [editingId, form, observeSchedulerSave, reload, saveAllowed, saving]);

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
        const json = (await res.json().catch(() => ({}))) as {
          error?: string;
          automation?: SerializedAutomation;
          schedulerPending?: boolean;
        };
        if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
        observeSchedulerSave(json);
        await reload();
      } catch (err) {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to update automation",
        );
      } finally {
        setBusyId(null);
      }
    },
    [observeSchedulerSave, reload],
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
      if (
        deleteName !== a.name ||
        !automationRowActions({
          allowed: access.allowed,
          status: a.status,
          busy: busyId === a.id,
          hasActiveRun: runs.some(
            (r) =>
              r.automationId === a.id &&
              (r.status === "queued" || r.status === "running"),
          ),
        }).delete
      )
        return;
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
    [reload, deleteName, access.allowed, busyId, runs],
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
      <header className="border-b border-border py-3">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-x-2 gap-y-1 px-4 sm:px-6">
          <h1 className="min-w-0 text-base font-medium text-foreground">
            Automations
          </h1>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void reload()}
              disabled={refreshing}
              aria-label="Refresh automations"
              title="Refresh"
              data-icon-button
              className="managed-hub-action automation-list-action size-8 p-0 text-muted-foreground hover:text-foreground"
            >
              <RefreshCw
                className={`size-3.5 ${refreshing ? "animate-spin" : ""}`}
                strokeWidth={1.5}
              />
            </Button>
            <Button
              type="button"
              size="sm"
              ref={newAutomationTrigger}
              onClick={openCreateDialog}
              disabled={!access.allowed}
              className="managed-hub-action automation-list-action h-8 gap-1.5 rounded-lg px-2.5 text-xs"
            >
              <Plus className="size-3.5" strokeWidth={1.5} />
              <span>New automation</span>
            </Button>
          </div>
        </div>
      </header>

      {/* Tabs */}
      <div className="border-b border-border">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-5 px-4 sm:px-6">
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
                aria-pressed={isActive}
                ref={tab.id === "automations" ? schedulesTab : undefined}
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
        <div className="mx-auto w-full max-w-5xl space-y-4 px-4 py-3 sm:px-6 sm:py-4">
          {!access.allowed ? (
            <ManagedHubNotice
              title={
                access.code === "PLAN_UPGRADE_REQUIRED"
                  ? "Automations require an active paid plan"
                  : "Automation access is unavailable"
              }
              action={
                access.code === "PLAN_UPGRADE_REQUIRED" ? (
                  <Button
                    asChild
                    variant="outline"
                    className="managed-hub-action"
                  >
                    <Link href="/pricing">View plans</Link>
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    className="managed-hub-action"
                    onClick={() => void reload()}
                    disabled={refreshing}
                  >
                    Retry
                  </Button>
                )
              }
            >
              {access.reason}
            </ManagedHubNotice>
          ) : null}
          {refreshError ? (
            <ManagedHubNotice
              error
              title="Automations could not refresh"
              action={
                <Button
                  variant="outline"
                  className="managed-hub-action"
                  disabled={refreshing}
                  onClick={() => void reload()}
                >
                  Retry
                </Button>
              }
            >
              {automations.length || runs.length
                ? "Showing the last loaded schedules and run history."
                : "No current results are available until the request succeeds."}
            </ManagedHubNotice>
          ) : null}
          {errorBanner ? (
            <ManagedHubNotice
              error
              title="Automation action could not complete"
            >
              {errorBanner}
            </ManagedHubNotice>
          ) : null}

          {activeTab === "automations" ? (
            automations.length === 0 ? (
              refreshError ? null : (
                <div className="rounded-xl border border-border bg-card px-6 py-12 text-center">
                  <CalendarClock
                    className="mx-auto size-5 text-muted-foreground"
                    strokeWidth={1.5}
                  />
                  <p className="mt-3 text-sm font-medium text-foreground">
                    No automations yet
                  </p>
                  <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
                    Schedule research, reports, or repository audits.
                  </p>
                  {access.allowed ? (
                    <Button
                      type="button"
                      className="managed-hub-action mt-4 gap-1.5"
                      onClick={openCreateDialog}
                    >
                      <Plus className="size-4" strokeWidth={1.5} />
                      Create automation
                    </Button>
                  ) : null}
                </div>
              )
            ) : (
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {automations.map((a) => {
                  const activeRun = runs.find(
                    (run) =>
                      run.automationId === a.id &&
                      (run.status === "queued" || run.status === "running"),
                  );
                  const needsRecovery = scheduleNeedsRecovery(
                    a,
                    pendingSchedulerClaims,
                  );
                  const actions = automationRowActions({
                    allowed: access.allowed,
                    status: a.status,
                    busy: busyId === a.id,
                    hasActiveRun: Boolean(activeRun),
                  });
                  return (
                    <div
                      key={a.id}
                      className="flex min-w-0 flex-col items-stretch gap-2 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4"
                    >
                      <div className="w-full min-w-0 flex-1 space-y-1 sm:w-auto">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <h2 className="max-w-full min-w-0 break-words text-sm font-medium text-foreground">
                            {a.name}
                          </h2>
                          {needsRecovery ? (
                            <span
                              role="status"
                              title="Schedule saved, but its runner is unconfirmed. Scheduled runs may not start."
                              className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400"
                            >
                              <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 rounded-full bg-amber-500"
                              />
                              Schedule needs recovery
                            </span>
                          ) : (
                            <ManagedRunStatus status={a.status} />
                          )}
                        </div>
                        {a.description ? (
                          <p className="line-clamp-2 break-words text-xs text-muted-foreground">
                            {a.description}
                          </p>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] leading-4 text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <Clock
                              className="size-3.5 shrink-0"
                              strokeWidth={1.5}
                            />
                            {formatScheduleLabel(a)}
                          </span>
                          {a.status === "active" &&
                          !needsRecovery &&
                          a.nextRunAt ? (
                            <span className="tabular-nums">
                              Next {formatRelative(a.nextRunAt)}
                            </span>
                          ) : null}
                          {a.lastRunAt ? (
                            <span className="tabular-nums">
                              Last {formatRelative(a.lastRunAt)}
                            </span>
                          ) : null}
                          <span className="inline-flex items-center gap-1">
                            <Cpu
                              className="size-3.5 shrink-0"
                              strokeWidth={1.5}
                            />
                            {a.executionMode === "sandbox_free"
                              ? "No VM · AI credits"
                              : "VM + AI credits"}
                          </span>
                          <span>
                            {a.maxSpendCentsPerRun
                              ? `Model target $${(a.maxSpendCentsPerRun / 100).toFixed(2)}/run`
                              : "No separate target"}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <Mail
                              className="size-3.5 shrink-0"
                              strokeWidth={1.5}
                            />
                            {a.notifyEmailOn === "always"
                              ? "Email on"
                              : a.notifyEmailOn === "failures_only"
                                ? "Email on failure"
                                : "No email"}
                          </span>
                          {a.repoOwner && a.repoName ? (
                            <span
                              className="max-w-full min-w-0 truncate font-mono"
                              title={`${a.repoOwner}/${a.repoName}`}
                            >
                              {a.repoOwner}/{a.repoName}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex w-full shrink-0 items-center justify-between gap-2 sm:w-auto">
                        {activeRun?.chatId ? (
                          <Button
                            asChild
                            variant="outline"
                            className="managed-hub-action automation-list-action h-8 gap-1.5 px-2.5 text-xs"
                          >
                            <Link href={`/chats/${activeRun.chatId}`}>
                              Open chat{" "}
                              <ArrowUpRight
                                className="size-4"
                                strokeWidth={1.5}
                              />
                            </Link>
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            disabled={!actions.run}
                            className="managed-hub-action automation-list-action h-8 gap-1.5 px-2.5 text-xs"
                            onClick={() => void handleRunNow(a)}
                          >
                            <Play className="size-4" strokeWidth={1.5} />
                            {activeRun
                              ? activeRun.status === "queued"
                                ? "Run queued"
                                : "Running"
                              : "Run now"}
                          </Button>
                        )}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              data-icon-button
                              className="managed-hub-action automation-list-action size-8"
                              aria-label={`Actions for ${a.name}`}
                              ref={(node) => {
                                if (node) rowActionRefs.current.set(a.id, node);
                                else rowActionRefs.current.delete(a.id);
                              }}
                            >
                              <MoreHorizontal
                                className="size-4"
                                strokeWidth={1.6}
                              />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            className="managed-hub-menu w-52"
                          >
                            <DropdownMenuItem
                              disabled={!actions.toggle}
                              onSelect={() => void handleTogglePause(a)}
                            >
                              {a.status === "active" ? (
                                <Pause className="size-4" />
                              ) : (
                                <Play className="size-4" />
                              )}
                              {a.status === "active" ? "Pause" : "Resume"}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={!actions.edit}
                              onSelect={() =>
                                setTimeout(() => openEditDialog(a), 0)
                              }
                            >
                              <Pencil className="size-4" /> Edit automation
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={!actions.delete}
                              onSelect={() =>
                                setTimeout(() => {
                                  dialogReturnFocus.current =
                                    rowActionRefs.current.get(a.id) ?? null;
                                  setDeleteTarget(a);
                                  setDeleteName("");
                                  setDialogError(null);
                                }, 0)
                              }
                              className="text-destructive"
                            >
                              <Trash2 className="size-4" /> Delete automation
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : runs.length === 0 ? (
            refreshError ? null : (
              <div className="rounded-xl border border-border bg-card px-6 py-12 text-center text-xs text-muted-foreground">
                No runs yet. A completed or active automation run will appear
                here with its chat.
              </div>
            )
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {runs.map((run) => {
                const isActive =
                  run.status === "running" || run.status === "queued";
                const isBusy = busyId === run.id;
                const duration = formatManagedDuration(run.durationMs);
                return (
                  <div
                    key={run.id}
                    className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="max-w-full min-w-0 break-words text-sm font-medium text-foreground">
                          {automationNameById.get(run.automationId) ??
                            "Automation"}
                        </span>
                        <ManagedRunStatus status={run.status} />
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
                          className="managed-hub-action gap-1.5 rounded-lg px-2.5 text-xs text-destructive"
                        >
                          <Square className="size-3 fill-current" />
                          <span>Stop</span>
                        </Button>
                      ) : null}
                      {run.chatId ? (
                        <Link
                          href={`/chats/${run.chatId}`}
                          className="managed-hub-action inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/60"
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
          <DialogContent
            onCloseAutoFocus={returnDialogFocus}
            className="managed-dialog flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-md"
          >
            <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12 text-left">
              <DialogTitle>Delete automation?</DialogTitle>
              <DialogDescription>
                This permanently deletes the schedule, stored automation memory,
                and run history. Pause instead if you may need it later.
              </DialogDescription>
            </DialogHeader>
            <div className="managed-dialog-body space-y-4 px-5 py-4">
              <p className="break-words rounded-lg border border-border bg-muted/25 p-3 text-sm font-medium">
                {deleteTarget.name}
              </p>
              <label className="block space-y-1 text-sm">
                <span>Type the automation name to confirm</span>
                <input
                  className={fieldClass}
                  value={deleteName}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setDeleteName(e.target.value)}
                />
              </label>
            </div>
            <div className="managed-dialog-footer flex flex-wrap justify-end gap-2">
              {dialogError ? (
                <p
                  role="alert"
                  className="w-full break-words text-xs text-destructive"
                >
                  {dialogError}
                </p>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="managed-hub-action"
                disabled={busyId === deleteTarget.id}
                onClick={() => setDeleteTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="managed-hub-action"
                disabled={
                  busyId === deleteTarget.id || deleteName !== deleteTarget.name
                }
                onClick={() => void handleDelete(deleteTarget)}
              >
                Delete permanently
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      {/* Create / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent
          onCloseAutoFocus={returnDialogFocus}
          className="managed-dialog flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-xl"
        >
          <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12 text-left">
            <DialogTitle className="text-lg font-semibold">
              {editingId ? "Edit automation" : "Create automation"}
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              Runs use model credits and plan limits. VM mode may use workspace
              time.
            </DialogDescription>
          </DialogHeader>

          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="managed-dialog-body space-y-4 px-5 py-4 text-sm">
              {!saveAllowed ? (
                <ManagedHubNotice title="Automation access is unavailable">
                  {!access.allowed
                    ? access.reason
                    : "Refresh to verify the schedule before saving."}
                </ManagedHubNotice>
              ) : null}
              {!editingId ? (
                <details
                  className="rounded-lg border border-border"
                  open={templatesOpen}
                  onToggle={(event) =>
                    setTemplatesOpen(event.currentTarget.open)
                  }
                >
                  <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm font-medium">
                    Start from a template{" "}
                    <ChevronDown className="size-4 text-muted-foreground" />
                  </summary>
                  <div className="grid gap-2 p-2 sm:grid-cols-3">
                    {TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.name}
                        type="button"
                        onClick={() => {
                          setTemplatesOpen(false);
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
                          }));
                          requestAnimationFrame(() =>
                            nameInputRef.current?.focus(),
                          );
                        }}
                        aria-pressed={
                          form.name === tpl.name && form.prompt === tpl.prompt
                        }
                        className="cursor-pointer rounded-lg border border-border bg-background p-3 text-left transition-colors duration-150 hover:bg-muted/50"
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
                </details>
              ) : null}

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="font-medium text-foreground">Name</span>
                  <input
                    type="text"
                    ref={nameInputRef}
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
                    <option value="sandbox">
                      VM (model credits + compute)
                    </option>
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
                        scheduleType: e.target
                          .value as FormState["scheduleType"],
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
                            aria-pressed={active}
                            className={`managed-hub-action cursor-pointer rounded-md border px-2 text-xs font-medium transition-colors duration-150 ${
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
                        Next {cronPreview.nextRuns.length} runs ({form.timezone}
                        )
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
                          aria-pressed={active}
                          className={`managed-hub-action cursor-pointer rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 ${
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

              <details className="rounded-lg border border-border">
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm font-medium">
                  Model and reasoning settings{" "}
                  <ChevronDown className="size-4 text-muted-foreground" />
                </summary>
                <div className="p-3 pt-1">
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
                          <option value={form.modelId}>
                            {form.modelId} (saved)
                          </option>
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
                </div>
              </details>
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
                    placeholder="No separate target"
                    className={fieldClass}
                  />
                  <p className="text-muted-foreground">
                    {runBudget === undefined
                      ? "Enter 1–5000 whole cents."
                      : runBudget === null
                        ? "No separate target; plan limits apply."
                        : `$${(runBudget / 100).toFixed(2)} model spend target per run.`}
                  </p>
                </label>
              </div>
              <div className="rounded-lg border p-3 text-sm">
                {budgetPreview ? (
                  <p>
                    At the target, up to roughly {budgetPreview.runs} scheduled
                    runs in 30 days:{" "}
                    <strong>${(budgetPreview.cents / 100).toFixed(2)}</strong>{" "}
                    in model credits.
                  </p>
                ) : (
                  <p>
                    {runBudget && form.scheduleType === "cron"
                      ? "Cron frequency varies; use the next-run preview to estimate your monthly model budget."
                      : "A monthly cost estimate needs a valid per-run model target."}
                  </p>
                )}
                <p className="mt-1 text-xs text-muted-foreground">
                  Estimate only. Excludes manual runs and VM usage; actual model
                  spend varies.
                </p>
              </div>
            </div>

            <div className="managed-dialog-footer flex flex-wrap justify-end gap-2">
              {dialogError ? (
                <p
                  role="alert"
                  className="w-full break-words text-xs text-destructive"
                >
                  {dialogError}
                </p>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="managed-hub-action"
                onClick={() => setDialogOpen(false)}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="managed-hub-action"
                disabled={
                  !saveAllowed ||
                  saving ||
                  !form.name.trim() ||
                  !form.prompt.trim() ||
                  runBudget === undefined
                }
              >
                {saving
                  ? "Saving…"
                  : editingId
                    ? "Save changes"
                    : "Create automation"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
