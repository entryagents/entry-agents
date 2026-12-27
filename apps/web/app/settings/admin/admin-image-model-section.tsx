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
import {
  getAdminImageModelSettings,
  setAdminImageModel,
} from "@/lib/admin/image-model-actions";

type Settings = Awaited<ReturnType<typeof getAdminImageModelSettings>>;

export function AdminImageModelSection() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let active = true;
    setError(false);
    getAdminImageModelSettings()
      .then((value) => {
        if (active) setSettings(value);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  const save = async (value: string) => {
    if (!settings || pending) return;
    const next = value === "__disabled__" ? null : value;
    setPending(true);
    try {
      await setAdminImageModel(next);
      setSettings((prev) => (prev ? { ...prev, modelId: next } : prev));
      toast.success("Image model updated");
    } catch {
      toast.error("Could not update the image model. Refresh and try again.");
    } finally {
      setPending(false);
    }
  };

  const catalogUnavailable = error || settings?.catalogAvailable === false;
  const paused = Boolean(settings && !settings.enabled);
  const noEligibleModels = Boolean(
    settings?.catalogAvailable && !settings.models.length,
  );
  const selected = settings?.models.find(
    (model) => model.id === settings.modelId,
  );
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>Image generation</CardTitle>
        <CardDescription>Gateway default · billed per image.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium">Default model</span>
          <Select
            value={
              settings
                ? (selected?.id ??
                  (settings.modelId ? "__unavailable__" : "__disabled__"))
                : ""
            }
            onValueChange={save}
            disabled={!settings || error || pending}
          >
            <SelectTrigger
              aria-label="Default image generation model"
              className="min-h-10 w-full sm:w-72"
            >
              <SelectValue placeholder={error ? "Unavailable" : "Loading…"} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__disabled__">No gateway default</SelectItem>
              {settings?.modelId && !selected && (
                <SelectItem value="__unavailable__" disabled>
                  Current model unavailable
                </SelectItem>
              )}
              {settings?.models.map((model) => (
                <SelectItem key={model.id} value={model.id}>
                  {model.name} · ${model.costMicros / 1_000_000}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {(catalogUnavailable || paused || noEligibleModels) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {paused && <span>Paused until billing is ready.</span>}
            {catalogUnavailable ? (
              <>
                <span>Catalog unavailable.</span>
                <button
                  type="button"
                  className="min-h-9 underline"
                  onClick={() => setAttempt((n) => n + 1)}
                >
                  Retry
                </button>
              </>
            ) : noEligibleModels ? (
              <span>No eligible models.</span>
            ) : null}
          </div>
        )}
        {selected && (
          <p className="text-xs text-muted-foreground">
            {selected.provider} ·{" "}
            {selected.quality
              ? `${selected.quality} quality`
              : "Provider default quality"}{" "}
            · {selected.sizes.join(", ")}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
