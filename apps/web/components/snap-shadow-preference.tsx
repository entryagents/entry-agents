"use client";

import { useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useSession } from "@/hooks/use-session";
import { fetcherNoStore } from "@/lib/swr";
import { snapPilotRevocationKey } from "@/lib/model-routing/snap-pilot-ui";

const ENDPOINT = "/api/settings/snap-shadow";
const CONSENT_REVISION = "coarse-state-shadow-v1";

type OwnPilotStatus = {
  accountId: string;
  consentRevision: string;
  enabled: boolean;
  available: boolean;
  previewAvailable: boolean;
};

export function SnapShadowPreference() {
  const { session, loading, isAdmin, error: authError } = useSession();
  const accountId = session?.user?.id;
  const key =
    !loading && !authError && isAdmin && accountId
      ? ([ENDPOINT, accountId] as const)
      : null;
  const { data, error, mutate } = useSWR<OwnPilotStatus>(
    key,
    ([url]) => fetcherNoStore<OwnPilotStatus>(url),
    { shouldRetryOnError: false },
  );
  const { mutate: mutateShared } = useSWRConfig();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  // The cache is account-keyed and the response is explicitly identity-
  // bound. Never render another admin's stale pilot or unavailable feature.
  if (
    !key ||
    error ||
    !data ||
    data.accountId !== accountId ||
    data.consentRevision !== CONSENT_REVISION ||
    (!data.available && !data.enabled)
  )
    return null;

  const toggle = async () => {
    if (inFlight.current || (!data.available && !data.enabled)) return;
    inFlight.current = true;
    setPending(true);
    const enabled = !data.enabled;
    try {
      const res = await fetch(ENDPOINT, {
        method: "PATCH",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          consent: enabled ? CONSENT_REVISION : "disabled",
        }),
      });
      if (!res.ok) throw new Error("unavailable");
      const saved = (await res.json()) as Pick<
        OwnPilotStatus,
        "accountId" | "enabled" | "consentRevision"
      >;
      if (
        saved.accountId !== accountId ||
        saved.enabled !== enabled ||
        saved.consentRevision !== CONSENT_REVISION
      )
        throw new Error("unconfirmed");
      // The local revocation tombstone dominates catalog data, including a
      // new stale response that starts AFTER this acknowledgement. It is
      // scoped to this exact account and cleared only by explicit new consent.
      await mutateShared(snapPilotRevocationKey(accountId), !enabled, {
        revalidate: false,
      });
      // Acknowledged revocation must remove the private preview from the
      // existing shared catalog immediately, even when revalidation fails.
      if (!enabled) {
        await mutateShared<Record<string, unknown>>(
          "/api/models",
          (current) => {
            if (!current || current.snapPilotPreviewAccountId !== accountId)
              return current;
            const { snapPilotPreviewAccountId: _, ...remaining } = current;
            return remaining;
          },
          { revalidate: false },
        );
      }
      // Consent was acknowledged by the owner-scoped response. Revalidation
      // failure may hide the controls until refresh; it must not claim the
      // already confirmed mutation itself failed.
      await mutate().catch(() => {});
      await mutateShared("/api/models").catch(() => {});
      toast.success(
        enabled ? "Decision pilot enabled" : "Decision pilot disabled",
      );
    } catch {
      toast.error("Could not confirm pilot consent. Try again.");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-border/70 px-3 py-3 sm:flex-row sm:items-center sm:justify-between"
      aria-label="Snap decision pilot"
    >
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-medium">Auto preview</span>
          <span className="text-xs text-muted-foreground">Admin pilot</span>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Shares task hints and coarse usage bands with Snap. No raw chat,
          customer charge or model routing change. Separate consent controls
          ATLAS export. Request and result expire after 30 days.
        </p>
        {data.enabled && !data.previewAvailable && (
          <p className="text-xs text-muted-foreground">
            Consent saved; preview is currently unavailable.
          </p>
        )}
      </div>
      <Button
        size="sm"
        variant="outline"
        className="shrink-0 self-start sm:self-center"
        disabled={pending}
        onClick={() => void toggle()}
      >
        {data.enabled ? "Revoke consent" : "Enable pilot"}
      </Button>
    </section>
  );
}
