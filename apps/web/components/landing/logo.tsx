import { EntryMark } from "@/components/entry-mark";

export function BetaBadge({ className }: { readonly className?: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded border border-current/20 px-1 py-0.5 text-[10px] font-medium leading-none tracking-normal ${className ?? ""}`}
    >
      Beta
    </span>
  );
}

export function Logo({
  className,
  showBeta = false,
}: {
  readonly className?: string;
  readonly showBeta?: boolean;
}) {
  return (
    <span
      className={`inline-flex items-center gap-2 whitespace-nowrap text-sm font-semibold tracking-tight leading-none ${className ?? ""}`}
    >
      <EntryMark className="size-5 shrink-0" />
      {showBeta ? (
        <span className="flex flex-col items-start gap-0.5 min-[420px]:flex-row min-[420px]:items-center min-[420px]:gap-1.5">
          <span>Entry Agents</span>
          <BetaBadge className="text-(--l-fg-2)" />
        </span>
      ) : (
        <span>Entry Agents</span>
      )}
    </span>
  );
}
