"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import {
  getAdminImageModelSettings,
  setAdminImageModelPolicy,
} from "@/lib/admin/image-model-actions";
import {
  formatImageRetailRange,
  type GatewayImageModel,
} from "@/lib/media/image-catalog";
import { IMAGE_TIERS, IMAGE_TIER_LABELS } from "@/lib/media/image-plan-tiers";
import type { ImageModelPolicy } from "@/lib/media/image-model-policy";
import type { PlanTierGroup } from "@/lib/billing/plans";
import { StagedImageModelList } from "./staged-image-model-list";
import { cn } from "@/lib/utils";

type Settings = Awaited<ReturnType<typeof getAdminImageModelSettings>>;

export function AdminImageModelSection() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [stagedModels, setStagedModels] = useState<GatewayImageModel[] | null>(
    null,
  );
  const [stagedFailed, setStagedFailed] = useState(false);
  const [draft, setDraft] = useState<ImageModelPolicy | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [tier, setTier] = useState<PlanTierGroup>("sprint");

  useEffect(() => {
    let active = true;
    setError(false);
    setStagedModels(null);
    setStagedFailed(false);
    const controller = new AbortController();
    // Admin endpoint performs the metrics-authenticated server-side projection.
    void fetch("/api/settings/gateway-metrics?path=%2Fstaged-image-models", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Staged catalog unavailable");
        const data = await response.json();
        if (!Array.isArray(data.models))
          throw new Error("Invalid staged catalog");
        if (active) setStagedModels(data.models);
      })
      .catch(() => {
        if (active) setStagedFailed(true);
      });
    getAdminImageModelSettings()
      .then((value) => {
        if (active) {
          setSettings(value);
          setDraft(value.policy);
        }
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [attempt]);

  const dirty = Boolean(
    settings &&
    draft &&
    JSON.stringify(settings.policy) !== JSON.stringify(draft),
  );
  const catalogUnavailable = error || settings?.catalogAvailable === false;
  const catalog = settings?.models ?? [];
  const catalogIds = new Set(catalog.map((model) => model.id));
  const update = (apply: (policy: ImageModelPolicy) => ImageModelPolicy) =>
    setDraft((prev) => (prev ? apply(prev) : prev));
  const updateTier = (
    apply: (
      tier: ImageModelPolicy["tiers"][PlanTierGroup],
    ) => ImageModelPolicy["tiers"][PlanTierGroup],
  ) =>
    update((policy) => ({
      ...policy,
      tiers: { ...policy.tiers, [tier]: apply(policy.tiers[tier]) },
    }));
  const setGlobalModel = (id: string, checked: boolean) =>
    update((policy) => {
      const enabledModelIds = checked
        ? [...new Set([...policy.enabledModelIds, id])]
        : policy.enabledModelIds.filter((x) => x !== id);
      if (checked) return { ...policy, enabledModelIds };
      // Removing a global model removes all tier entitlements and defaults.
      const tiers = { ...policy.tiers };
      for (const t of IMAGE_TIERS) {
        const item = tiers[t];
        tiers[t] = {
          ...item,
          allowedModelIds: item.allowedModelIds.filter((x) => x !== id),
          defaultModelId:
            item.defaultModelId === id ? null : item.defaultModelId,
        };
      }
      return {
        ...policy,
        enabledModelIds,
        defaultModelId:
          policy.defaultModelId === id ? null : policy.defaultModelId,
        tiers,
      };
    });
  const save = async () => {
    if (!draft || !settings || pending || !dirty) return;
    setPending(true);
    try {
      const result = await setAdminImageModelPolicy(draft, settings.revision);
      setSettings((prev) =>
        prev ? { ...prev, revision: result.revision, policy: draft } : prev,
      );
      toast.success("Image settings saved");
    } catch {
      toast.error("Could not save image settings. Refresh and try again.");
    } finally {
      setPending(false);
    }
  };
  const globalEnabled = new Set(draft?.enabledModelIds);
  const tierPolicy = draft?.tiers[tier];
  const tierAllowed = new Set(tierPolicy?.allowedModelIds);
  // Retain stale saved IDs as removable rows even during catalog outage.
  const modelRows = [
    ...catalog.map((model) => ({
      id: model.id,
      label: model.name,
      price: formatImageRetailRange(model),
      details: [
        model.quality ? `${model.quality} default` : "Default quality",
        model.defaultSize,
        ...(model.tariffs
          ? [
              `${new Set(model.tariffs.map((row) => row.quality)).size} qualities`,
            ]
          : []),
      ].join(" · "),
      available: true,
    })),
    ...(draft?.enabledModelIds ?? [])
      .filter((id) => !catalogIds.has(id))
      .map((id) => ({
        id,
        label: id,
        price: null,
        details: "Unavailable",
        available: false,
      })),
  ];

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Image models</CardTitle>
          {settings && !settings.runtimeEnabled && (
            <span className="text-xs text-muted-foreground">
              Paused for billing safety
            </span>
          )}
        </div>
        <CardDescription>
          Enable models · control access by plan.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <StagedImageModelList
          models={stagedModels ?? []}
          liveIds={catalogIds}
        />
        {stagedFailed && !catalogUnavailable && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>Configured catalog unavailable.</span>
            <button
              type="button"
              className="min-h-9 underline"
              onClick={() => setAttempt((n) => n + 1)}
              disabled={pending || dirty}
            >
              Retry
            </button>
          </div>
        )}
        {catalogUnavailable && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>Catalog unavailable.</span>
            <button
              type="button"
              className="min-h-9 underline"
              onClick={() => setAttempt((n) => n + 1)}
              disabled={pending || dirty}
            >
              Retry
            </button>
          </div>
        )}
        {!draft ? (
          <p className="text-xs text-muted-foreground">
            {error ? "Settings unavailable." : "Loading…"}
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium">Gateway image access</span>
              <Switch
                aria-label="Enable gateway image access"
                checked={draft.enabled}
                disabled={pending || (!draft.enabled && catalogUnavailable)}
                onCheckedChange={(enabled) =>
                  update((policy) => ({ ...policy, enabled }))
                }
              />
            </div>
            <div className="space-y-1">
              <div className="text-xs font-medium text-muted-foreground">
                Enabled models
              </div>
              <div className="max-h-48 overflow-y-auto rounded-lg border border-border/60">
                {modelRows.length === 0 ? (
                  <p className="p-3 text-xs text-muted-foreground">
                    No eligible models.
                  </p>
                ) : (
                  modelRows.map((model) => (
                    <label
                      key={model.id}
                      className="flex min-h-11 cursor-pointer items-center gap-2 border-b border-border/50 px-2 py-1.5 last:border-b-0"
                    >
                      <input
                        type="checkbox"
                        className="size-4 shrink-0 accent-primary cursor-pointer"
                        checked={globalEnabled.has(model.id)}
                        aria-label={`Enable ${model.label} globally`}
                        disabled={
                          pending ||
                          (!globalEnabled.has(model.id) && !model.available)
                        }
                        onChange={(event) =>
                          setGlobalModel(model.id, event.target.checked)
                        }
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words text-sm">
                          {model.label}
                        </span>
                        <span className="block break-words text-[11px] text-muted-foreground">
                          {model.details}
                          {model.price !== null && <> · {model.price}/image</>}
                        </span>
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">Gateway default</span>
              <Select
                value={draft.defaultModelId ?? "__none__"}
                disabled={pending}
                onValueChange={(id) =>
                  update((policy) => ({
                    ...policy,
                    defaultModelId: id === "__none__" ? null : id,
                  }))
                }
              >
                <SelectTrigger
                  aria-label="Gateway default image model"
                  className="min-h-10 w-full sm:w-56"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">No default</SelectItem>
                  {modelRows
                    .filter((model) => globalEnabled.has(model.id))
                    .map((model) => (
                      <SelectItem
                        key={model.id}
                        value={model.id}
                        disabled={!model.available}
                      >
                        {model.label}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-3 border-t border-border/60 pt-3">
              <div
                className="flex flex-wrap items-center gap-1"
                aria-label="Image plan tier"
              >
                {IMAGE_TIERS.map((item) => (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={tier === item}
                    onClick={() => setTier(item)}
                    className={cn(
                      "min-h-9 rounded-md px-2.5 text-xs",
                      tier === item
                        ? "bg-muted text-foreground font-medium"
                        : "text-muted-foreground hover:bg-muted/60",
                    )}
                  >
                    {IMAGE_TIER_LABELS[item]}
                  </button>
                ))}
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium">
                  {IMAGE_TIER_LABELS[tier]} image access
                </span>
                <Switch
                  aria-label={`Enable ${IMAGE_TIER_LABELS[tier]} image access`}
                  checked={tierPolicy!.enabled}
                  disabled={
                    pending || (!tierPolicy!.enabled && catalogUnavailable)
                  }
                  onCheckedChange={(enabled) =>
                    updateTier((item) => ({ ...item, enabled }))
                  }
                />
              </div>
              <div className="max-h-44 overflow-y-auto rounded-lg border border-border/60">
                {modelRows.filter((model) => globalEnabled.has(model.id))
                  .length === 0 ? (
                  <p className="p-3 text-xs text-muted-foreground">
                    Enable a model above.
                  </p>
                ) : (
                  modelRows
                    .filter((model) => globalEnabled.has(model.id))
                    .map((model) => (
                      <label
                        key={model.id}
                        className="flex min-h-11 cursor-pointer items-center gap-2 border-b border-border/50 px-2 last:border-b-0"
                      >
                        <input
                          type="checkbox"
                          className="size-4 shrink-0 accent-primary cursor-pointer"
                          checked={tierAllowed.has(model.id)}
                          aria-label={`Allow ${model.label} on ${IMAGE_TIER_LABELS[tier]}`}
                          disabled={
                            pending ||
                            (!tierAllowed.has(model.id) && !model.available)
                          }
                          onChange={(event) => {
                            const checked = event.target.checked;
                            updateTier((item) => ({
                              ...item,
                              allowedModelIds: checked
                                ? [
                                    ...new Set([
                                      ...item.allowedModelIds,
                                      model.id,
                                    ]),
                                  ]
                                : item.allowedModelIds.filter(
                                    (x) => x !== model.id,
                                  ),
                              defaultModelId:
                                !checked && item.defaultModelId === model.id
                                  ? null
                                  : item.defaultModelId,
                            }));
                          }}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block break-words text-sm">
                            {model.label}
                          </span>
                          {model.price !== null && (
                            <span className="block break-words text-[11px] tabular-nums text-muted-foreground">
                              {model.price}/image
                            </span>
                          )}
                        </span>
                      </label>
                    ))
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">Plan default</span>
                <Select
                  value={tierPolicy!.defaultModelId ?? "__inherit__"}
                  disabled={pending}
                  onValueChange={(id) =>
                    updateTier((item) => ({
                      ...item,
                      defaultModelId: id === "__inherit__" ? null : id,
                    }))
                  }
                >
                  <SelectTrigger
                    aria-label={`${IMAGE_TIER_LABELS[tier]} default image model`}
                    className="min-h-10 w-full sm:w-56"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__inherit__">
                      Inherit gateway default
                    </SelectItem>
                    {modelRows
                      .filter((model) => tierAllowed.has(model.id))
                      .map((model) => (
                        <SelectItem
                          key={model.id}
                          value={model.id}
                          disabled={!model.available}
                        >
                          {model.label}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
              <p className="text-xs text-muted-foreground">
                Billed from existing credits.
              </p>
              <div className="flex items-center gap-2">
                {dirty && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => setDraft(settings!.policy)}
                  >
                    Reset
                  </Button>
                )}
                <Button size="sm" disabled={!dirty || pending} onClick={save}>
                  {pending ? "Saving…" : "Save"}
                </Button>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
