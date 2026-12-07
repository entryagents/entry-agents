"use client";

import { useState } from "react";
import { CheckIcon, ShieldCheck, ShieldAlert, ShieldOff } from "lucide-react";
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
  ask: "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
  autoAccept:
    "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
  fullAccess:
    "border-red-500/20 bg-red-500/[0.06] text-red-600 hover:bg-red-500/[0.11] dark:border-red-400/25 dark:bg-red-500/10 dark:text-red-400",
};

const ORDER: PermissionMode[] = ["ask", "autoAccept", "fullAccess"];

export function nextPermissionMode(current: PermissionMode): PermissionMode {
  const idx = ORDER.indexOf(current);
  return ORDER[(idx + 1) % ORDER.length] ?? "ask";
}

/**
 * Compact composer control for the 3-way tool-approval permission mode.
 */
export function PermissionModeSelector({
  value,
  onChange,
  disabled = false,
}: PermissionModeSelectorProps) {
  const [open, setOpen] = useState(false);
  const Icon = ICONS[value];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              aria-label={`Permissions: ${LABELS[value]}`}
              className={cn(
                "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] disabled:pointer-events-none disabled:opacity-60",
                TRIGGER_TONE[value],
              )}
            >
              <Icon className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span className="hidden sm:inline">{LABELS[value]}</span>
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8} className="px-2 py-1 text-xs">
          <span>Permissions</span>
          <kbd className="ml-1.5 rounded border border-border/60 bg-muted/60 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
            ⇧Tab
          </kbd>
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-[208px] rounded-xl border-border/80 p-1.5 shadow-md"
      >
        <div className="space-y-0.5">
          {ORDER.map((mode) => {
            const ModeIcon = ICONS[mode];
            const isSelected = value === mode;
            const isDanger = mode === "fullAccess";
            return (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  setOpen(false);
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
