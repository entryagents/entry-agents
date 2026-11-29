import { cn } from "@/lib/utils";

/**
 * Quiet decorative cloud touch for public page headers.
 * Place inside a `relative` container; it is absolutely positioned,
 * non-interactive, and uses currentColor-free tinted neutrals.
 */
export function CloudBackdrop({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-x-0 top-0 z-0 h-64 overflow-hidden text-stone-500 opacity-[0.08] dark:text-stone-300 dark:opacity-[0.07]",
        className,
      )}
    >
      <svg
        className="absolute -top-6 right-[-4rem] h-48 w-[28rem] md:right-[6%]"
        viewBox="0 0 448 192"
        fill="currentColor"
      >
        <circle cx="140" cy="120" r="56" />
        <circle cx="206" cy="92" r="64" />
        <circle cx="276" cy="116" r="52" />
        <rect x="84" y="116" width="244" height="60" rx="30" />
      </svg>
      <svg
        className="absolute top-24 left-[-3rem] h-28 w-64 md:left-[8%]"
        viewBox="0 0 256 112"
        fill="currentColor"
      >
        <circle cx="96" cy="66" r="34" />
        <circle cx="140" cy="52" r="40" />
        <rect x="56" y="64" width="150" height="36" rx="18" />
      </svg>
    </div>
  );
}
