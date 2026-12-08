"use client";

import {
  CheckIcon,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Gauge,
  Lock,
  Route,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ModelSelectorUsageView } from "@/components/model-selector-usage-view";
import {
  getProviderDisplayName,
  ProviderIcon,
} from "@/components/provider-icons";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { groupByProvider, type ModelOption } from "@/lib/model-options";
import { selectLatestGatewayModelId } from "@/lib/models";
import { cn } from "@/lib/utils";

const AUTO_MODEL_ID = "auto";

interface ModelSelectorCompactProps {
  value: string;
  modelOptions: ModelOption[];
  onChange: (modelId: string) => void;
  disabled?: boolean;
  /** True while a turn is currently running — changing model remains unlocked and applies cleanly to the next prompt. */
  appliesToNextPrompt?: boolean;
  onCloseAutoFocus?: () => void;
  /** True when the signed-in user is on the Free plan
   * -- every model not unlocked by the admin in Platform Settings renders
   * locked with an upgrade prompt instead of being selectable. */
  isFreeTierLocked?: boolean;
  /** The primary model ID unlocked by the admin for Free-tier users (or null if none). */
  freePlanModelId?: string | null;
  /** Model IDs unlocked by the admin for Free-tier users. */
  freeTierUnlockedModelIds?: readonly string[];
  /** Called when a Free-tier user clicks "Upgrade" inside the locked-
   * model popup -- typically routes to /pricing. */
  onUpgradeRequired?: () => void;
  /** Optional unified Thinking effort state (replaces separate composer effort dropdown). */
  reasoningEffort?: string | null;
  defaultReasoningEffort?: string | null;
  onReasoningEffortChange?: (effort: string) => void;
  /** Optional chat context usage widget rendered inside the Usage drill-down view. */
  contextUsageSlot?: ReactNode;
}

type SelectorView =
  | { kind: "models" }
  | { kind: "effort"; model: ModelOption }
  | { kind: "usage" };

export function ModelSelectorCompact({
  value,
  modelOptions,
  onChange,
  disabled = false,
  appliesToNextPrompt = false,
  onCloseAutoFocus,
  isFreeTierLocked = false,
  freePlanModelId,
  freeTierUnlockedModelIds,
  onUpgradeRequired,
  reasoningEffort,
  defaultReasoningEffort,
  onReasoningEffortChange,
  contextUsageSlot,
}: ModelSelectorCompactProps) {
  const unlockedModelIds = useMemo(
    () =>
      new Set(
        [freePlanModelId, ...(freeTierUnlockedModelIds ?? [])].filter(
          Boolean,
        ) as string[],
      ),
    [freePlanModelId, freeTierUnlockedModelIds],
  );
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<SelectorView>({ kind: "models" });
  const [lockedModel, setLockedModel] = useState<ModelOption | null>(null);
  const [optimisticModelId, setOptimisticModelId] = useState(value);

  useEffect(() => {
    setOptimisticModelId(value);
  }, [value]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setView({ kind: "models" });
    }
  };

  useEffect(() => {
    if (disabled) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      const isModelShortcut =
        event.metaKey &&
        event.altKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        event.code === "Slash";

      if (!isModelShortcut || event.repeat) {
        return;
      }

      event.preventDefault();
      setOpen(true);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [disabled]);

  const handleSelect = (modelId: string) => {
    setOptimisticModelId(modelId);
    onChange(modelId);
    setOpen(false);
    setView({ kind: "models" });
  };

  const latestModelId = useMemo(
    () => selectLatestGatewayModelId(modelOptions),
    [modelOptions],
  );
  const fallbackOption = useMemo(
    () =>
      modelOptions.find((option) => option.id === latestModelId) ??
      modelOptions[0],
    [modelOptions, latestModelId],
  );

  const isAutoSelected = optimisticModelId === AUTO_MODEL_ID;
  const selectedOption = isAutoSelected
    ? undefined
    : modelOptions.find((option) => option.id === optimisticModelId);

  useEffect(() => {
    if (
      !isAutoSelected &&
      modelOptions.length > 0 &&
      !selectedOption &&
      fallbackOption &&
      fallbackOption.id !== optimisticModelId
    ) {
      setOptimisticModelId(fallbackOption.id);
      onChange(fallbackOption.id);
    }
  }, [
    isAutoSelected,
    modelOptions.length,
    selectedOption,
    fallbackOption,
    optimisticModelId,
    onChange,
  ]);

  const isSelectedModelLocked =
    !isAutoSelected &&
    isFreeTierLocked &&
    Boolean(optimisticModelId) &&
    !unlockedModelIds.has(optimisticModelId);

  const displayText = isAutoSelected
    ? "Auto"
    : (selectedOption?.shortLabel ??
      fallbackOption?.shortLabel ??
      optimisticModelId);

  const selectedEffortLabel = useMemo(() => {
    if (
      !onReasoningEffortChange ||
      !selectedOption?.reasoningEffortLevels ||
      selectedOption.reasoningEffortLevels.length === 0
    ) {
      return null;
    }
    const activeVal =
      reasoningEffort ??
      defaultReasoningEffort ??
      selectedOption.defaultReasoningEffort;
    const match = selectedOption.reasoningEffortLevels.find(
      (l) => l.value === activeVal,
    );
    return match?.label ?? null;
  }, [
    onReasoningEffortChange,
    selectedOption,
    reasoningEffort,
    defaultReasoningEffort,
  ]);

  const groups = useMemo(() => groupByProvider(modelOptions), [modelOptions]);

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label="Change model"
            aria-keyshortcuts="Meta+Alt+/"
            title={
              isSelectedModelLocked
                ? "This model requires a paid plan — click to switch models"
                : appliesToNextPrompt
                  ? "Change model for next prompt (⌘⌥/)"
                  : "Change model (⌘⌥/)"
            }
            className={cn(
              "flex h-8 min-w-0 max-w-full shrink items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-background/60 hover:text-foreground active:scale-[0.98] disabled:pointer-events-none disabled:opacity-60 sm:text-sm",
              isSelectedModelLocked && "text-amber-600 dark:text-amber-400",
            )}
          >
            {isAutoSelected ? (
              <Route className="size-3.5 shrink-0" strokeWidth={1.5} />
            ) : (
              selectedOption && (
                <ProviderIcon
                  provider={selectedOption.provider}
                  className="size-3.5 shrink-0"
                />
              )
            )}
            <span className="max-w-[136px] truncate sm:max-w-[168px]">
              {displayText}
            </span>
            {selectedEffortLabel && (
              <span className="hidden text-[11px] font-normal text-muted-foreground/75 sm:inline">
                {selectedEffortLabel}
              </span>
            )}
            {isSelectedModelLocked && (
              <Lock className="size-3 shrink-0" strokeWidth={1.75} />
            )}
            <ChevronDown className="size-3 shrink-0" strokeWidth={1.5} />
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="w-72 overflow-hidden rounded-xl border-border/80 p-0 shadow-md"
          align="start"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onCloseAutoFocus?.();
          }}
        >
          {view.kind === "usage" ? (
            <ModelSelectorUsageView
              onBack={() => setView({ kind: "models" })}
              contextUsageSlot={contextUsageSlot}
            />
          ) : view.kind === "effort" ? (
            <div className="p-2">
              <button
                type="button"
                onClick={() => setView({ kind: "models" })}
                className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer"
              >
                <ChevronLeft
                  className="size-3.5 text-muted-foreground"
                  strokeWidth={1.75}
                />
                <span className="truncate">{view.model.shortLabel}</span>
              </button>
              <div className="mt-2 px-2 text-[11px] text-muted-foreground">
                Thinking effort
              </div>
              <div className="mt-1 space-y-0.5">
                {(view.model.reasoningEffortLevels ?? []).map((level) => {
                  const isCurrentModel = optimisticModelId === view.model.id;
                  const activeEffort =
                    reasoningEffort ??
                    defaultReasoningEffort ??
                    view.model.defaultReasoningEffort;
                  const isActive =
                    isCurrentModel && activeEffort === level.value;
                  return (
                    <button
                      key={level.value}
                      type="button"
                      onClick={() => {
                        if (!isCurrentModel) {
                          setOptimisticModelId(view.model.id);
                          onChange(view.model.id);
                        }
                        onReasoningEffortChange?.(level.value);
                        setOpen(false);
                        setView({ kind: "models" });
                      }}
                      className={cn(
                        "flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition-colors cursor-pointer",
                        isActive
                          ? "bg-muted/70 font-medium text-foreground"
                          : "text-foreground/90 hover:bg-muted/50",
                      )}
                    >
                      <span>{level.label}</span>
                      {isActive && (
                        <CheckIcon
                          className="size-3.5 shrink-0 text-foreground"
                          strokeWidth={1.75}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <>
              <Command>
                <CommandList className="max-h-72">
                  <CommandEmpty>No models found.</CommandEmpty>
                  <CommandGroup heading="Model">
                    <CommandItem
                      value="auto smart route planner flash"
                      onSelect={() => handleSelect(AUTO_MODEL_ID)}
                      className="flex items-center gap-1.5"
                    >
                      <Route
                        className="mr-0.5 size-3.5 shrink-0 opacity-75"
                        strokeWidth={1.5}
                      />
                      <span className="min-w-0 truncate">Auto</span>
                      <span className="ml-1 shrink-0 text-[11px] text-muted-foreground">
                        Smart route
                      </span>
                      <CheckIcon
                        className={cn(
                          "ml-auto size-4 shrink-0 text-primary transition-opacity",
                          isAutoSelected ? "opacity-100" : "opacity-0",
                        )}
                      />
                    </CommandItem>
                  </CommandGroup>
                  {groups.map((group) => (
                    <CommandGroup
                      key={group.provider}
                      heading={getProviderDisplayName(group.provider)}
                    >
                      {group.options.map((option) => {
                        const isLocked =
                          isFreeTierLocked && !unlockedModelIds.has(option.id);
                        const isSelected = optimisticModelId === option.id;
                        const hasEffortLevels =
                          Boolean(onReasoningEffortChange) &&
                          Array.isArray(option.reasoningEffortLevels) &&
                          option.reasoningEffortLevels.length > 0;
                        const optionEffortLabel = isSelected
                          ? selectedEffortLabel
                          : option.reasoningEffortLevels?.find(
                              (l) => l.value === option.defaultReasoningEffort,
                            )?.label;

                        return (
                          <CommandItem
                            key={option.id}
                            value={`${option.label} ${option.shortLabel} ${option.provider} ${option.id}`}
                            onSelect={() => {
                              if (isLocked) {
                                setOpen(false);
                                setLockedModel(option);
                                return;
                              }
                              handleSelect(option.id);
                            }}
                            className={cn(
                              "flex items-center gap-1.5",
                              isLocked && "opacity-60",
                            )}
                          >
                            <ProviderIcon
                              provider={option.provider}
                              className="mr-0.5 size-3.5 shrink-0 opacity-75"
                            />
                            <span className="min-w-0 truncate">
                              {option.shortLabel}
                            </span>
                            {optionEffortLabel && !isLocked && (
                              <span className="shrink-0 text-[11px] text-muted-foreground/80">
                                {optionEffortLabel}
                              </span>
                            )}
                            {isLocked ? (
                              <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                                <Lock className="size-3" />
                                Upgrade
                              </span>
                            ) : (
                              <span className="ml-auto flex shrink-0 items-center gap-1">
                                {option.id === latestModelId && (
                                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                    latest
                                  </span>
                                )}
                                <CheckIcon
                                  className={cn(
                                    "size-3.5 shrink-0 text-primary transition-opacity",
                                    isSelected ? "opacity-100" : "opacity-0",
                                  )}
                                />
                                {hasEffortLevels && (
                                  <button
                                    type="button"
                                    aria-label={`Configure thinking effort for ${option.shortLabel}`}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setView({
                                        kind: "effort",
                                        model: option,
                                      });
                                    }}
                                    className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
                                  >
                                    <ChevronRight
                                      className="size-3.5"
                                      strokeWidth={1.6}
                                    />
                                  </button>
                                )}
                              </span>
                            )}
                          </CommandItem>
                        );
                      })}
                    </CommandGroup>
                  ))}
                </CommandList>
              </Command>
              {appliesToNextPrompt ? (
                <div className="border-t border-border/60 bg-muted/30 px-2.5 py-1.5">
                  <p className="text-[11px] leading-snug text-muted-foreground">
                    Applies to your next prompt without interrupting the current
                    run.
                  </p>
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => setView({ kind: "usage" })}
                className="flex w-full items-center gap-2 border-t border-border/70 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/50 cursor-pointer"
              >
                <Gauge
                  className="size-3.5 shrink-0 text-muted-foreground"
                  strokeWidth={1.5}
                />
                <span className="flex-1">View usage</span>
                <ChevronRight
                  className="size-3.5 shrink-0 text-muted-foreground"
                  strokeWidth={1.6}
                />
              </button>
            </>
          )}
        </PopoverContent>
      </Popover>
      <Dialog
        open={lockedModel !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setLockedModel(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <div className="mb-1 flex size-9 items-center justify-center rounded-full border border-border/70 bg-muted/60">
              <Lock
                className="size-4 text-muted-foreground"
                strokeWidth={1.5}
              />
            </div>
            <DialogTitle>
              {lockedModel?.shortLabel ?? "This model"} is a paid model
            </DialogTitle>
            <DialogDescription>
              Your Free plan only includes starter models. Upgrade to Plus or
              Builder to unlock paid models, including{" "}
              {lockedModel?.shortLabel ?? "this one"}.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="sm:justify-end">
            <Button variant="ghost" onClick={() => setLockedModel(null)}>
              Maybe later
            </Button>
            <Button
              onClick={() => {
                setLockedModel(null);
                onUpgradeRequired?.();
              }}
            >
              Upgrade
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
