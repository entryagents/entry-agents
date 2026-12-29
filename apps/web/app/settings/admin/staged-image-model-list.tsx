import {
  formatImageRetailRange,
  type GatewayImageModel,
} from "@/lib/media/image-catalog";

/** Read-only staging; live entitlement controls must use only the live catalog. */
export function StagedImageModelList({
  models,
  liveIds,
}: {
  models: readonly GatewayImageModel[];
  liveIds: ReadonlySet<string>;
}) {
  const staged = models.filter((model) => !liveIds.has(model.id));
  if (!staged.length) return null;
  return (
    <div className="space-y-1 rounded-md border border-border/60 px-3 py-2 text-xs">
      <p className="text-muted-foreground">
        Configured · not available in live catalog
      </p>
      <ul className="max-h-48 space-y-1 overflow-y-auto">
        {staged.map((model) => (
          <li key={model.id} className="flex flex-wrap justify-between gap-x-2">
            <span className="break-all">{model.id}</span>
            <span className="text-muted-foreground tabular-nums">
              {formatImageRetailRange(model)} / image
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
