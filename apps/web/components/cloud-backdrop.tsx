import Image from "next/image";
import { cn } from "@/lib/utils";

/**
 * Cloud sky band for public page headers, the same photo the landing hero
 * uses, faded out toward the content. Place inside a `relative` container;
 * it is absolutely positioned and non-interactive.
 */
export function CloudBackdrop({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-x-0 top-0 z-0 h-[26rem] overflow-hidden opacity-60 [mask-image:linear-gradient(to_bottom,black_0%,black_35%,transparent_100%)] dark:opacity-45",
        className,
      )}
    >
      <Image
        src="/images/hero-cloud-light.jpg"
        alt=""
        fill
        sizes="100vw"
        className="object-cover dark:hidden"
        style={{ objectPosition: "56% 30%" }}
      />
      <Image
        src="/images/hero-cloud-dark.jpg"
        alt=""
        fill
        sizes="100vw"
        className="hidden object-cover dark:block"
        style={{ objectPosition: "56% 30%" }}
      />
    </div>
  );
}
