"use client";

import { isImeComposing } from "@/lib/ime-keyboard";
import { formatTokens } from "@entry-agents/shared";
import {
  formatPercentDisplay,
  contextEstimateDescription,
} from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/context-usage-model";
import {
  ContextRingIcon,
  ModelSelectorContextView,
  type ModelSelectorContextInfo,
} from "@/components/model-selector-context-view";

import {
  CheckIcon,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Gauge,
  Lock,
  Route,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { useSession } from "@/hooks/use-session";
import {
  claimModelCreditNotice,
  createModelCreditToastOwnership,
  getModelCreditNotice,
  type ModelCreditValues,
} from "@/lib/model-credit-notice";
import { ModelSelectorUsageView } from "@/components/model-selector-usage-view";
import { ProviderIcon } from "@/components/provider-icons";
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
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/use-mobile";
import { groupByProvider, type ModelOption } from "@/lib/model-options";
import { selectLatestGatewayModelId } from "@/lib/models";
import { fetcher } from "@/lib/swr";
import { cn } from "@/lib/utils";
import {
  canShowSnapPilotAutoPreview,
  snapPilotRevocationKey,
} from "@/lib/model-routing/snap-pilot-ui";

const AUTO_MODEL_ID = "auto";
const MODEL_CREDIT_TOAST_ID = "entry-model-credit-notice";
const modelCreditToastOwnership = createModelCreditToastOwnership(() =>
  toast.dismiss(MODEL_CREDIT_TOAST_ID),
);

interface ModelSelectorCompactProps {
  value: string;
  modelOptions: ModelOption[];
  onChange: (modelId: string) => void;
  disabled?: boolean;
  appliesToNextPrompt?: boolean;
  onCloseAutoFocus?: () => void;
  isFreeTierLocked?: boolean;
  freePlanModelId?: string | null;
  freeTierUnlockedModelIds?: readonly string[];
  onUpgradeRequired?: () => void;
  reasoningEffort?: string | null;
  defaultReasoningEffort?: string | null;
  onReasoningEffortChange?: (effort: string) => void;
  contextInfo?: ModelSelectorContextInfo | null;
  autoModeEnabled?: boolean;
  allowSnapPilotPreview?: boolean;
}

type SelectorView =
  | { kind: "models" }
  | { kind: "effort"; model: ModelOption }
  | { kind: "usage" }
  | { kind: "context" };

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
  contextInfo,
  autoModeEnabled: autoModeEnabledProp,
  allowSnapPilotPreview = false,
}: ModelSelectorCompactProps) {
  const {
    data: modelsApiMeta,
    error: modelsApiError,
    isValidating: modelPricesRefreshing,
    mutate: refreshModels,
  } = useSWR<{
    autoModeEnabled?: boolean;
    snapPilotPreviewAccountId?: string;
    modelCreditValues?: ModelCreditValues | null;
  }>("/api/models", fetcher);
  const {
    session,
    loading: sessionLoading,
    isAdmin,
    error: sessionError,
  } = useSession();
  // SWR can retain a previous session after an auth transport failure. It
  // is not verification of the account that owns a cached credit receipt.
  const accountId =
    sessionLoading || sessionError ? undefined : session?.user?.id;
  const { data: snapPilotRevoked } = useSWR<boolean>(
    snapPilotRevocationKey(accountId),
    null,
  );
  const authSnapshotAvailable = session !== null;
  const seenCreditNotices = useRef(new Map<string, string>());
  const activeCreditRate = useRef<{ key: string; fingerprint: string } | null>(
    null,
  );
  const deliberateSelection = useRef<string | null>(null);
  const [selectionRevision, setSelectionRevision] = useState(0);
  const creditToastSelector = useRef(Symbol("model-credit-selector")).current;
  const confirmedAccount = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (!sessionError && (sessionLoading || !authSnapshotAvailable)) return;
    const next = accountId ?? null;
    const previous = confirmedAccount.current;
    confirmedAccount.current = next;
    // Initial hydration is not a switch; an explicit failed verification
    // must hide the previous account's credit notice until identity returns.
    if (previous !== undefined && previous !== next) {
      modelCreditToastOwnership.accountTransition(previous, next);
      deliberateSelection.current = null;
      activeCreditRate.current = null;
    }
  }, [accountId, authSnapshotAvailable, sessionLoading, sessionError]);

  useEffect(
    () => () => modelCreditToastOwnership.unmount(creditToastSelector),
    [creditToastSelector],
  );

  function noteDeliberateSelection(modelId: string) {
    deliberateSelection.current = modelId;
    setSelectionRevision((revision) => revision + 1);
  }
  const autoModeEnabled =
    autoModeEnabledProp ?? modelsApiMeta?.autoModeEnabled ?? true;
  const snapAutoPreview = canShowSnapPilotAutoPreview({
    interactive: allowSnapPilotPreview,
    globalAutoEnabled: autoModeEnabled,
    accountId,
    previewAccountId: snapPilotRevoked
      ? null
      : modelsApiMeta?.snapPilotPreviewAccountId,
    admin: isAdmin,
    loading: sessionLoading,
    failed: Boolean(modelsApiError || sessionError),
  });
  const isMobile = useIsMobile();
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
  // Rates may be edited by an administrator while the tab stays open.
  // Refresh the existing shared model request once per opening, not per row
  // hover, keystroke, or model. Normal focus/reconnect behavior remains SWR.
  useEffect(() => {
    if (open && accountId) void refreshModels().catch(() => {});
  }, [open, accountId, refreshModels]);
  const contextRowRef = useRef<HTMLButtonElement>(null);
  const contextBackRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (view.kind === "context")
      contextBackRef.current?.focus({ preventScroll: true });
  }, [view.kind]);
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
    if (disabled) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const isModelShortcut =
        event.metaKey &&
        event.altKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        event.code === "Slash";

      if (!isModelShortcut || event.repeat) return;
      event.preventDefault();
      setOpen(true);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [disabled]);

  const handleSelect = (modelId: string) => {
    noteDeliberateSelection(modelId);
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

  const isAutoSelected =
    (autoModeEnabled || snapAutoPreview) && optimisticModelId === AUTO_MODEL_ID;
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

  const modelCreditValues =
    !modelsApiError && !modelPricesRefreshing
      ? modelsApiMeta?.modelCreditValues
      : null;
  const modelCreditNotice = useMemo(
    () =>
      !disabled && !isSelectedModelLocked && selectedOption
        ? getModelCreditNotice(
            modelCreditValues,
            accountId,
            selectedOption.id,
            selectedOption.shortLabel,
          )
        : null,
    [
      accountId,
      disabled,
      isSelectedModelLocked,
      modelCreditValues,
      selectedOption,
    ],
  );

  useEffect(() => {
    if (!selectedOption || disabled || isSelectedModelLocked || !accountId)
      return;
    if (modelCreditValues?.accountId !== accountId) return;
    let storage: Storage | null = null;
    try {
      storage = window.localStorage;
    } catch {
      // Browsers can disable persistent storage.
    }
    if (!modelCreditNotice) return;
    const key = JSON.stringify([accountId, selectedOption.id]);
    const previous = activeCreditRate.current;
    const observedChange =
      previous?.key === key &&
      previous.fingerprint !== modelCreditNotice.fingerprint;
    activeCreditRate.current = {
      key,
      fingerprint: modelCreditNotice.fingerprint,
    };
    const deliberate = deliberateSelection.current === selectedOption.id;
    if (deliberate) deliberateSelection.current = null;
    if (
      claimModelCreditNotice(
        modelCreditNotice,
        seenCreditNotices.current,
        storage,
        deliberate,
        observedChange,
      )
    ) {
      modelCreditToastOwnership.claim(accountId, creditToastSelector);
      toast.message(modelCreditNotice.title, {
        id: MODEL_CREDIT_TOAST_ID,
        description: modelCreditNotice.description,
        duration: 6500,
        position: "top-center",
      });
    }
  }, [
    accountId,
    creditToastSelector,
    disabled,
    isSelectedModelLocked,
    modelCreditNotice,
    modelCreditValues,
    selectedOption,
    selectionRevision,
  ]);

  const displayText = isAutoSelected
    ? snapAutoPreview
      ? "Auto preview"
      : "Auto"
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

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      disabled={disabled}
      onClick={isMobile ? () => setOpen(true) : undefined}
      aria-haspopup={isMobile ? "dialog" : undefined}
      aria-expanded={isMobile ? open : undefined}
      data-composer-model=""
      aria-label={`Change model: ${displayText}${selectedEffortLabel ? `, ${selectedEffortLabel} reasoning` : ""}`}
      aria-keyshortcuts="Meta+Alt+/"
      title={
        isAutoSelected && snapAutoPreview
          ? "Decision pilot only. Snap does not choose the execution model."
          : isSelectedModelLocked
            ? "This model requires a paid plan — click to switch models"
            : appliesToNextPrompt
              ? "Change model for next prompt (⌘⌥/)"
              : "Change model (⌘⌥/)"
      }
      className={cn(
        "flex h-8 min-w-0 max-w-full shrink items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-background/60 hover:text-foreground active:scale-[0.98] disabled:pointer-events-none disabled:opacity-60 sm:text-sm cursor-pointer",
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
      <span className="min-w-0 max-w-[168px] truncate">{displayText}</span>
      {selectedEffortLabel && (
        <span
          data-composer-effort
          className="hidden shrink-0 text-[11px] font-normal text-muted-foreground/75 sm:inline"
        >
          {selectedEffortLabel}
        </span>
      )}
      {isSelectedModelLocked && (
        <Lock className="size-3 shrink-0" strokeWidth={1.75} />
      )}
      <ChevronDown className="size-3 shrink-0" strokeWidth={1.5} />
    </button>
  );

  const panelBody =
    view.kind === "context" && contextInfo ? (
      <ModelSelectorContextView
        info={contextInfo}
        backRef={contextBackRef}
        onBack={() => {
          setView({ kind: "models" });
          window.requestAnimationFrame(() =>
            contextRowRef.current?.focus({ preventScroll: true }),
          );
        }}
        onClose={() => handleOpenChange(false)}
      />
    ) : view.kind === "usage" ? (
      <ModelSelectorUsageView
        onBack={() => setView({ kind: "models" })}
        modelCreditNotice={modelCreditNotice}
      />
    ) : view.kind === "effort" ? (
      <div className="p-3 sm:p-2">
        <button
          type="button"
          onClick={() => setView({ kind: "models" })}
          className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/60 cursor-pointer sm:py-1 sm:text-xs"
        >
          <ChevronLeft
            className="size-4 text-muted-foreground sm:size-3.5"
            strokeWidth={1.75}
          />
          <span className="truncate">{view.model.shortLabel}</span>
        </button>
        <div className="mt-2 px-2 text-xs text-muted-foreground sm:text-[11px]">
          Thinking effort
        </div>
        <div className="mt-1 space-y-0.5 pb-2 sm:pb-0">
          {(view.model.reasoningEffortLevels ?? []).map((level) => {
            const isCurrentModel = optimisticModelId === view.model.id;
            const activeEffort =
              reasoningEffort ??
              defaultReasoningEffort ??
              view.model.defaultReasoningEffort;
            const isActive = isCurrentModel && activeEffort === level.value;
            return (
              <button
                key={level.value}
                type="button"
                onClick={() => {
                  noteDeliberateSelection(view.model.id);
                  if (!isCurrentModel) {
                    setOptimisticModelId(view.model.id);
                    onChange(view.model.id);
                  }
                  onReasoningEffortChange?.(level.value);
                  setOpen(false);
                  setView({ kind: "models" });
                }}
                className={cn(
                  "flex w-full items-center justify-between rounded-lg px-2.5 py-2.5 text-left text-sm transition-colors cursor-pointer sm:px-2 sm:py-1.5 sm:text-xs",
                  isActive
                    ? "bg-muted/70 font-medium text-foreground"
                    : "text-foreground/90 hover:bg-muted/50",
                )}
              >
                <span>{level.label}</span>
                {isActive && (
                  <CheckIcon
                    className="size-4 shrink-0 text-foreground sm:size-3.5"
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
          <CommandList className="max-h-[45vh] sm:max-h-72">
            <CommandEmpty>No models found</CommandEmpty>
            <CommandGroup>
              {autoModeEnabled || snapAutoPreview ? (
                <CommandItem
                  value={
                    snapAutoPreview
                      ? "auto preview decision pilot"
                      : "auto smart route planner flash"
                  }
                  onSelect={() => handleSelect(AUTO_MODEL_ID)}
                  className="flex items-center gap-2 py-2.5 sm:gap-1.5 sm:py-1.5"
                >
                  <Route
                    className="mr-0.5 size-4 shrink-0 opacity-75 sm:size-3.5"
                    strokeWidth={1.5}
                  />
                  <span className="min-w-0 truncate text-sm sm:text-xs">
                    {snapAutoPreview ? "Auto preview" : "Auto"}
                  </span>
                  <span className="ml-1 shrink-0 text-xs text-muted-foreground sm:text-[11px]">
                    {snapAutoPreview ? "Decision only" : "Smart route"}
                  </span>
                  <CheckIcon
                    className={cn(
                      "ml-auto size-4 shrink-0 text-primary transition-opacity",
                      isAutoSelected ? "opacity-100" : "opacity-0",
                    )}
                  />
                </CommandItem>
              ) : null}
              {groups.flatMap((group) =>
                group.options.map((option) => {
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
                        if (hasEffortLevels) {
                          setView({ kind: "effort", model: option });
                          return;
                        }
                        handleSelect(option.id);
                      }}
                      className={cn(
                        "flex items-center gap-2 py-2.5 sm:gap-1.5 sm:py-1.5",
                        isLocked && "opacity-60",
                      )}
                    >
                      <ProviderIcon
                        provider={option.provider}
                        className="mr-0.5 size-4 shrink-0 opacity-75 sm:size-3.5"
                      />
                      <span className="min-w-0 truncate text-sm sm:text-xs">
                        {option.label}
                      </span>
                      {optionEffortLabel && !isLocked && (
                        <span className="shrink-0 text-xs text-muted-foreground/80 sm:text-[11px]">
                          {optionEffortLabel}
                        </span>
                      )}
                      {isLocked ? (
                        <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                          <Lock className="size-3" />
                          Upgrade
                        </span>
                      ) : (
                        <span className="ml-auto flex shrink-0 items-center gap-1.5">
                          {option.id === latestModelId && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                              latest
                            </span>
                          )}
                          <CheckIcon
                            className={cn(
                              "size-4 shrink-0 text-primary transition-opacity sm:size-3.5",
                              isSelected ? "opacity-100" : "opacity-0",
                            )}
                          />
                          {hasEffortLevels && (
                            <ChevronRight
                              className="size-4 shrink-0 text-muted-foreground sm:size-3.5"
                              strokeWidth={1.6}
                            />
                          )}
                        </span>
                      )}
                    </CommandItem>
                  );
                }),
              )}
            </CommandGroup>
          </CommandList>
        </Command>
        <div className="border-t border-border/60">
          {contextInfo !== undefined ? (
            <button
              ref={contextRowRef}
              type="button"
              disabled={!contextInfo}
              aria-label={
                contextInfo?.currentUsageAvailable
                  ? `Context ${contextInfo.provenance.kind === "estimate" ? "estimated " : ""}${formatPercentDisplay(contextInfo.pct)}% used${contextInfo.warn ? ", near limit" : ""}, ${formatTokens(contextInfo.usedTokens)} of ${formatTokens(contextInfo.maxTokens)} tokens`
                  : contextInfo
                    ? contextInfo.contextLimitAvailable
                      ? "Context, awaiting usage"
                      : "Context window unavailable"
                    : "Context unavailable"
              }
              title={
                contextInfo
                  ? (contextEstimateDescription(contextInfo.provenance) ??
                    undefined)
                  : undefined
              }
              onClick={() => setView({ kind: "context" })}
              className="flex w-full min-w-0 items-center gap-2.5 px-4 py-3 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/50 cursor-pointer disabled:opacity-60 disabled:cursor-default sm:px-3 sm:py-2 sm:text-xs"
            >
              <ContextRingIcon
                pct={contextInfo?.pct ?? 0}
                warn={contextInfo?.warn}
                className="size-4 sm:size-3.5"
              />
              <span className="flex-1">Context</span>
              <span className="truncate font-mono text-xs font-normal text-muted-foreground tabular-nums sm:text-[11px]">
                {contextInfo?.currentUsageAvailable
                  ? `${formatTokens(contextInfo.usedTokens)} / ${formatTokens(contextInfo.maxTokens)} · ${contextInfo.provenance.kind === "estimate" ? "~" : ""}${formatPercentDisplay(contextInfo.pct)}%`
                  : contextInfo
                    ? contextInfo.contextLimitAvailable
                      ? "Awaiting usage"
                      : "Window unavailable"
                    : "Unavailable"}
              </span>
              <ChevronRight
                className="size-4 shrink-0 text-muted-foreground sm:size-3.5"
                strokeWidth={1.6}
              />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setView({ kind: "usage" })}
            className="flex w-full items-center gap-2.5 px-4 py-3 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/50 cursor-pointer sm:px-3 sm:py-2 sm:text-xs"
          >
            <Gauge
              className="size-4 shrink-0 text-muted-foreground sm:size-3.5"
              strokeWidth={1.5}
            />
            <span className="flex-1">View usage</span>
            <ChevronRight
              className="size-4 shrink-0 text-muted-foreground sm:size-3.5"
              strokeWidth={1.6}
            />
          </button>
        </div>
      </>
    );

  return (
    <>
      {isMobile ? (
        <>
          {triggerButton}
          <Drawer open={open} onOpenChange={handleOpenChange}>
            <DrawerContent
              className="max-h-[70vh] rounded-t-2xl pb-safe"
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                triggerRef.current?.focus({ preventScroll: true });
              }}
            >
              <DrawerTitle className="sr-only">Model and usage</DrawerTitle>
              {view.kind === "models" ? (
                <div className="px-4 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                  Model
                </div>
              ) : null}
              <div className="overflow-y-auto">{panelBody}</div>
            </DrawerContent>
          </Drawer>
        </>
      ) : (
        <Popover open={open} onOpenChange={handleOpenChange}>
          <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
          <PopoverContent
            className="w-72 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto rounded-xl border-border/80 p-0 shadow-md"
            align="start"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (onCloseAutoFocus) onCloseAutoFocus();
              else triggerRef.current?.focus({ preventScroll: true });
            }}
          >
            {panelBody}
          </PopoverContent>
        </Popover>
      )}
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
              Your Free plan only includes starter models. Upgrade to Sprint or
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
