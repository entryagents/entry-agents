"use client";

import { CheckIcon, ChevronLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { formatImageRetailRange } from "@/lib/media/image-catalog";
import type { UserImageModelSettings } from "@/lib/media/image-user-access";
import { fetcherNoStore } from "@/lib/swr";
import { ProviderIcon } from "@/components/provider-icons";
import { cn } from "@/lib/utils";

const ENDPOINT = "/api/settings/image-models";
export function ModelSelectorImageView({ onBack }: { onBack: () => void }) {
  const { data, error, isLoading, mutate } = useSWR<UserImageModelSettings>(
    ENDPOINT,
    fetcherNoStore,
  );
  const [pending, setPending] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  const select = async (modelId: string | null) => {
    if (
      pending ||
      (data && data.preferredModelId === modelId) ||
      (modelId !== null && !data?.runtimeEnabled)
    )
      return;
    setPending(true);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId }),
      });
      if (!res.ok) throw new Error("unavailable");
      await mutate();
      toast.success("Image model saved");
    } catch {
      toast.error("Could not save image model. Try again.");
    } finally {
      setPending(false);
    }
  };
  const selected = data?.preferredModelId ?? null;
  const unavailable = !!error || data?.catalogAvailable === false;
  const eligible = data?.eligibleModels ?? [];
  const inherited = eligible.find((model) => model.id === data?.defaultModelId);
  return (
    <div className="p-3 sm:p-2">
      <button
        ref={back}
        type="button"
        onClick={onBack}
        className="flex min-h-9 w-full items-center gap-1.5 rounded-lg px-1.5 text-left text-sm font-medium hover:bg-muted/60 sm:text-xs"
      >
        <ChevronLeft className="size-4 shrink-0 text-muted-foreground" /> Image
        models
      </button>
      <p className="px-1.5 pb-2 text-xs text-muted-foreground">
        {data?.runtimeEnabled
          ? "Agent-generated images · billed per image."
          : "Gateway image generation paused."}
      </p>
      {isLoading && !data ? (
        <p className="px-1.5 py-3 text-xs text-muted-foreground">Loading…</p>
      ) : (
        <>
          {unavailable && (
            <div className="flex items-center gap-2 px-1.5 pb-2 text-xs text-muted-foreground">
              <span>Catalog unavailable.</span>
              <button
                type="button"
                disabled={pending}
                onClick={() => void mutate()}
                className="min-h-9 underline"
              >
                Retry
              </button>
            </div>
          )}
          {data?.selection === "unavailable" && selected && (
            <p className="px-1.5 pb-2 text-xs text-muted-foreground">
              Saved model unavailable.{" "}
              {data.runtimeEnabled
                ? "Choose another or use plan default."
                : "Use plan default to clear."}
            </p>
          )}
          {!unavailable && data?.reason && (
            <p className="px-1.5 pb-2 text-xs text-muted-foreground">
              {data.reason === "platform-disabled"
                ? "Image access is off."
                : data.reason === "tier-disabled"
                  ? "Not included on your plan."
                  : data.reason === "free-capacity"
                    ? "Free access unavailable."
                    : "No eligible image models."}
            </p>
          )}
          <div className="max-h-52 space-y-0.5 overflow-y-auto">
            <button
              type="button"
              disabled={pending}
              aria-pressed={selected === null && Boolean(data)}
              onClick={() => void select(null)}
              className={cn(
                "flex min-h-10 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-muted/60 disabled:opacity-60",
                selected === null && data && "bg-muted/60",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className="block text-sm sm:text-xs">Plan default</span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {inherited ? inherited.name : "No eligible default"}
                </span>
              </span>
              {selected === null && data && (
                <CheckIcon className="size-4 shrink-0 text-primary" />
              )}
            </button>
            {eligible.map((model) => (
              <button
                key={model.id}
                type="button"
                disabled={pending || unavailable || !data?.runtimeEnabled}
                aria-pressed={selected === model.id}
                onClick={() => void select(model.id)}
                className={cn(
                  "flex min-h-10 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-muted/60 disabled:opacity-60",
                  selected === model.id && "bg-muted/60",
                )}
              >
                <ProviderIcon
                  provider={model.provider}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm sm:text-xs">
                    {model.name}
                  </span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {model.quality
                      ? `${model.quality} default`
                      : "Default quality"}{" "}
                    · {model.defaultSize}
                  </span>
                </span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatImageRetailRange(model)}
                </span>
                <CheckIcon
                  className={cn(
                    "size-4 shrink-0 text-primary",
                    selected === model.id ? "opacity-100" : "opacity-0",
                  )}
                />
              </button>
            ))}
          </div>
          <p className="px-1.5 pt-2 text-[11px] text-muted-foreground">
            Per image · existing credit balance.
          </p>
        </>
      )}
    </div>
  );
}
