/** Shared high-craft metric tile used across every admin overview & user section. */
export function AdminStatCard({
  label,
  value,
  description,
}: {
  label: string;
  value: string;
  description?: string;
}) {
  return (
    <div className="flex flex-col justify-between rounded-xl border border-border/70 bg-card p-4 transition-colors hover:border-border">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span className="mt-2 font-mono text-xl font-semibold tracking-tight tabular-nums text-foreground sm:text-2xl">
        {value}
      </span>
      {description ? (
        <span className="mt-1.5 truncate font-mono text-xs tabular-nums text-muted-foreground">
          {description}
        </span>
      ) : null}
    </div>
  );
}
