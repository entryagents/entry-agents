"use client";
import { useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useSession } from "@/hooks/use-session";
import { fetcherNoStore } from "@/lib/swr";
const endpoint = "/api/settings/snap-training";
const revision = "atlas-own-native-decisions-v1";
type Status = {
  accountId: string;
  revision: string;
  enabled: boolean;
  available: boolean;
};
export function SnapTrainingPreference() {
  const { session, loading, isAdmin, error: authError } = useSession();
  const accountId = session?.user?.id;
  const key =
    !loading && !authError && isAdmin && accountId
      ? ([endpoint, accountId] as const)
      : null;
  const { data, error, mutate } = useSWR<Status>(
    key,
    ([url]) => fetcherNoStore<Status>(url),
    { shouldRetryOnError: false },
  );
  const [pending, setPending] = useState(false);
  if (
    !key ||
    error ||
    !data ||
    data.accountId !== accountId ||
    data.revision !== revision ||
    (!data.available && !data.enabled)
  )
    return null;
  const toggle = async () => {
    if (pending || (!data.available && !data.enabled)) return;
    setPending(true);
    const enabled = !data.enabled;
    try {
      const response = await fetch(endpoint, {
        method: "PATCH",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          trainingConsent: enabled ? revision : "disabled",
        }),
      });
      if (!response.ok) throw new Error("unavailable");
      const saved = (await response.json()) as Status;
      if (
        saved.accountId !== accountId ||
        saved.revision !== revision ||
        saved.enabled !== enabled
      )
        throw new Error("unconfirmed");
      await mutate({ ...data, enabled }, { revalidate: false });
      await mutate().catch(() => {});
      toast.success(
        enabled ? "ATLAS data consent enabled" : "ATLAS data consent revoked",
      );
    } catch {
      toast.error("Could not confirm training consent.");
    } finally {
      setPending(false);
    }
  };
  return (
    <section
      aria-label="ATLAS data consent"
      className="flex flex-col gap-3 rounded-lg border border-border/70 px-3 py-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 space-y-1">
        <span className="text-sm font-medium">ATLAS data consent</span>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Allow export of your future sanitized Snap decisions for model
          improvement. No raw chats or customer data. Records expire after 30
          days; revocation removes export eligibility, not copies already
          downloaded.
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="shrink-0 self-start sm:self-center"
        disabled={pending}
        onClick={() => void toggle()}
      >
        {data.enabled ? "Revoke data consent" : "Allow training export"}
      </Button>
    </section>
  );
}
