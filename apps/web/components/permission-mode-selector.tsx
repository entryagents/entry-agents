"use client";

import { useState } from "react";
import {
  CheckIcon,
  ListChecks,
  ShieldCheck,
  ShieldAlert,
  ShieldOff,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

export type PermissionMode = "ask" | "autoAccept" | "fullAccess";

interface PermissionModeSelectorProps {
  value: PermissionMode;
  onChange: (value: PermissionMode) => void;
  planMode?: boolean;
  onPlanModeChange?: (enabled: boolean) => void;
  disabled?: boolean;
}

const LABELS: Record<PermissionMode, string> = {
  ask: "Ask",
  autoAccept: "Auto-accept",
  fullAccess: "Full access",
};

const HINTS: Record<PermissionMode, string> = {
  ask: "Approve risky actions",
  autoAccept: "Auto-approve web only",
  fullAccess: "Skip all approvals",
};

const ICONS: Record<PermissionMode, typeof ShieldCheck> = {
  ask: ShieldCheck,
  autoAccept: ShieldAlert,
  fullAccess: ShieldOff,
};

const TRIGGER_TONE: Record<PermissionMode, string> = {
  ask: "text-muted-foreground hover:text-foreground",
  autoAccept: "text-muted-foreground hover:text-foreground",
  fullAccess:
    "text-red-600 hover:text-red-500 dark:text-red-400 dark:hover:text-red-300",
};

const ORDER: PermissionMode[] = ["ask", "autoAccept", "fullAccess"];

export function nextPermissionMode(current: PermissionMode): PermissionMode {
  const idx = ORDER.indexOf(current);
  return ORDER[(idx + 1) % ORDER.length] ?? "ask";
}

/**
 * Compact composer control for Plan Mode + tool-approval permission modes.
 */
export function PermissionModeSelector({
  value,
  onChange,
  planMode = false,
  onPlanModeChange,
  disabled = false,
}: PermissionModeSelectorProps) {
  const [open, setOpen] = useState(false);
  const Icon = planMode ? ListChecks : ICONS[value];
  const triggerTone = planMode
    ? "text-emerald-600 hover:text-emerald-500 dark:text-emerald-400 dark:hover:text-emerald-300"
    : TRIGGER_TONE[value];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              data-composer-permission=""
              aria-label={
                planMode
                  ? "Mode: Plan (read-only)"
                  : `Permissions: ${LABELS[value]}`
              }
              className={cn(
                "inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] disabled:pointer-events-none disabled:opacity-60",
                triggerTone,
              )}
            >
              <Icon className="size-4 shrink-0" strokeWidth={1.5} />
              <span data-composer-permission-label="">
                {planMode ? "Plan" : LABELS[value]}
              </span>
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8} className="px-2 py-1 text-xs">
          <span>{planMode ? "Plan mode (read-only)" : "Permissions"}</span>
          <kbd className="ml-1.5 rounded border border-border/60 bg-muted/60 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
            ⇧Tab
          </kbd>
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-[216px] rounded-xl border-border/80 p-1.5 shadow-md"
      >
        <div className="space-y-0.5">
          {onPlanModeChange ? (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onPlanModeChange(!planMode);
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]",
                planMode
                  ? "bg-muted/70 text-foreground"
                  : "text-foreground/90 hover:bg-muted/50",
              )}
            >
              <ListChecks
                className={cn(
                  "size-3.5 shrink-0",
                  planMode
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-muted-foreground",
                )}
                strokeWidth={1.5}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-medium leading-4">
                  Plan
                </span>
                <span className="block truncate text-[11px] leading-4 text-muted-foreground">
                  Read-only planning
                </span>
              </span>
              {planMode && (
                <CheckIcon
                  className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                  strokeWidth={1.75}
                />
              )}
            </button>
          ) : null}
          {ORDER.map((mode) => {
            const ModeIcon = ICONS[mode];
            const isSelected = !planMode && value === mode;
            const isDanger = mode === "fullAccess";
            return (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  setOpen(false);
                  if (planMode) {
                    onPlanModeChange?.(false);
                  }
                  onChange(mode);
                }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]",
                  isSelected
                    ? "bg-muted/70 text-foreground"
                    : "text-foreground/90 hover:bg-muted/50",
                )}
              >
                <ModeIcon
                  className={cn(
                    "size-3.5 shrink-0",
                    isDanger
                      ? "text-red-500 dark:text-red-400"
                      : "text-muted-foreground",
                  )}
                  strokeWidth={1.5}
                />
                <span className="min-w-0 flex-1">
                  <span
                    className={cn(
                      "block text-xs font-medium leading-4",
                      isDanger && "text-red-600 dark:text-red-400",
                    )}
                  >
                    {LABELS[mode]}
                  </span>
                  <span className="block truncate text-[11px] leading-4 text-muted-foreground">
                    {HINTS[mode]}
                  </span>
                </span>
                {isSelected && (
                  <CheckIcon
                    className={cn(
                      "size-3.5 shrink-0",
                      isDanger
                        ? "text-red-500 dark:text-red-400"
                        : "text-foreground",
                    )}
                    strokeWidth={1.75}
                  />
                )}
              </button>
            );
          })}
        </div>
        <div className="mt-1 flex items-center justify-between border-t border-border/60 px-2 pt-1.5 text-[11px] text-muted-foreground">
          <span>Cycle mode</span>
          <kbd className="rounded border border-border/70 bg-muted/40 px-1 py-0.5 font-mono text-[10px]">
            ⇧Tab
          </kbd>
        </div>
      </PopoverContent>
    </Popover>
  );
}
