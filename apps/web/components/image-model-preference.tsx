"use client";

import { useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Label } from "@/components/ui/label";
import { formatImageRetailRange } from "@/lib/media/image-catalog";
import type { UserImageModelSettings } from "@/lib/media/image-user-access";
import { fetcherNoStore } from "@/lib/swr";

const ENDPOINT = "/api/settings/image-models";

/** A settings-only preference. It never generates images or changes text
 * models, and is hidden unless the current catalog and entitlement allow it. */
export function ImageModelPreference() {
  const { data, error, mutate } = useSWR<UserImageModelSettings>(
    ENDPOINT,
    fetcherNoStore,
  );
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  if (
    error ||
    !data?.runtimeEnabled ||
    !data.catalogAvailable ||
    !data.configured ||
    data.reason ||
    data.eligibleModels.length === 0
  ) {
    return null;
  }

  const selected = data.preferredModelId;
  const eligible = data.eligibleModels;
  const inherited = eligible.find((model) => model.id === data.defaultModelId);
  const explicit = eligible.find((model) => model.id === selected);
  const unavailable = selected !== null && !explicit;
  const current = selected === null ? inherited : explicit;

  const select = async (value: string) => {
    const modelId = value === "" ? null : value;
    if (
      inFlight.current ||
      selected === modelId ||
      (modelId !== null && !eligible.some((model) => model.id === modelId))
    ) {
      return;
    }
    inFlight.current = true;
    setPending(true);
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId }),
      });
      if (!res.ok) throw new Error("unavailable");
      const refreshed = await mutate();
      if (!refreshed || refreshed.preferredModelId !== modelId)
        throw new Error("unconfirmed");
      toast.success("Image model saved");
    } catch {
      toast.error("Could not confirm image model. Try again.");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return (
    <div className="grid min-w-0 gap-2">
      <Label htmlFor="preferred-image-model">Image model</Label>
      <select
        id="preferred-image-model"
        aria-describedby="preferred-image-model-hint"
        aria-busy={pending}
        value={selected ?? ""}
        disabled={pending}
        onChange={(event) => void select(event.currentTarget.value)}
        className="h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 text-sm text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <option value="">
          Plan default{inherited ? ` · ${inherited.name}` : " (none)"}
        </option>
        {unavailable && (
          <option value={selected} disabled>
            Saved model unavailable
          </option>
        )}
        {eligible.map((model) => (
          <option key={model.id} value={model.id}>
            {model.name} · {formatImageRetailRange(model)}/image
          </option>
        ))}
      </select>
      <p
        id="preferred-image-model-hint"
        className="text-xs text-muted-foreground"
      >
        {unavailable
          ? "Choose another model or plan default."
          : current
            ? `${formatImageRetailRange(current)}/image · existing credit balance.`
            : "No eligible plan default."}
      </p>
    </div>
  );
}
