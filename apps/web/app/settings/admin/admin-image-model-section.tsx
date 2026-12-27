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

  const selected = settings?.models.find(
    (model) => model.id === settings.modelId,
  );
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>Image generation</CardTitle>
        <CardDescription>
          Default gateway image model for chats. Each managed generation uses
          the configured per-image tariff.
        </CardDescription>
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
        {(error || settings?.catalogAvailable === false) && (
          <button
            type="button"
            className="min-h-9 text-xs underline"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry catalog
          </button>
        )}
        {settings?.catalogAvailable === false && (
          <p className="text-xs text-muted-foreground">
            The image catalog is currently unavailable. You can still disable
            the default.
          </p>
        )}
        {settings && !settings.enabled && (
          <p className="text-xs text-muted-foreground">
            Gateway image generation is paused. You can configure a model before
            activating customer access.
          </p>
        )}
        {settings?.catalogAvailable && !settings.models.length && (
          <p className="text-xs text-muted-foreground">
            No eligible image models are available on the gateway.
          </p>
        )}
        {selected && (
          <p className="text-xs text-muted-foreground">
            {selected.provider} · ${selected.costMicros / 1_000_000} retail per
            image ·{" "}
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
