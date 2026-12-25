"use client";

import { AlertCircle, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { EntryLoadingScreen } from "@/components/entry-loading-screen";
import { EntryMark } from "@/components/entry-mark";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { formatUsdCents } from "@/lib/format-usd";
import { triggerBillingSync } from "@/components/sidebar-billing-widget";

import {
  parseVerificationResponse,
  verifyWithBoundedRechecks,
  type VerificationResult,
} from "./payment-verification";

function BillingCallbackInner() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const [result, setResult] = useState<VerificationResult>({
    phase: "loading",
  });
  const [countdown, setCountdown] = useState(3);

  const checkoutId = searchParams.get("checkout_id");
  const [retry, setRetry] = useState(0);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    if (!checkoutId) {
      setResult({
        phase: "error",
        message: "No checkout session found.",
        retryable: false,
      });
      setChecking(false);
      return;
    }

    const controller = new AbortController();
    let delayTimer: number | undefined;
    let resolveDelay: (() => void) | undefined;
    const check = async (): Promise<VerificationResult> => {
      const requestController = new AbortController();
      const abort = () => requestController.abort();
      controller.signal.addEventListener("abort", abort, { once: true });
      const timeout = window.setTimeout(abort, 10_000);
      try {
        const response = await fetch(
          `/api/billing/verify?checkout_id=${encodeURIComponent(checkoutId)}`,
          { cache: "no-store", signal: requestController.signal },
        );
        return parseVerificationResponse(
          response.status,
          await response.json().catch(() => null),
        );
      } catch {
        return {
          phase: "error",
          message: "Payment verification is temporarily unavailable.",
          retryable: true,
        };
      } finally {
        window.clearTimeout(timeout);
        controller.signal.removeEventListener("abort", abort);
      }
    };
    void verifyWithBoundedRechecks({
      check,
      wait: (ms) =>
        new Promise<void>((resolve) => {
          resolveDelay = resolve;
          delayTimer = window.setTimeout(resolve, ms);
        }),
      publish: setResult,
      signal: controller.signal,
    }).finally(() => {
      if (!controller.signal.aborted) setChecking(false);
    });
    return () => {
      controller.abort();
      if (delayTimer !== undefined) window.clearTimeout(delayTimer);
      resolveDelay?.();
    };
  }, [checkoutId, retry]);

  const recheck = () => {
    setChecking(true);
    setRetry((prev) => prev + 1);
  };

  useEffect(() => {
    if (result.phase !== "success") return;
    triggerBillingSync();
    setCountdown(3);
    const interval = window.setInterval(() => {
      setCountdown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    const timeout = window.setTimeout(() => {
      router.replace("/settings/billing");
    }, 3000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timeout);
    };
  }, [result.phase, router]);

  if (result.phase === "loading") {
    return <EntryLoadingScreen label="Confirming payment..." />;
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-background px-4 text-foreground">
      <Card className="w-full max-w-sm overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <CardContent className="px-6 pb-7 pt-10 text-center sm:px-8">
          <div className="mb-5 flex justify-center">
            <div className="flex size-12 items-center justify-center rounded-xl border border-border/80 bg-muted/40">
              <EntryMark className="size-6 text-foreground" />
            </div>
          </div>

          {result.phase === "success" && (
            <div className="space-y-5">
              <div className="space-y-1.5">
                <h1 className="text-xl font-semibold tracking-tight">
                  {result.kind === "topup"
                    ? "Credit top-up successful"
                    : "Plan pass active"}
                </h1>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {result.kind === "topup"
                    ? result.amountCents
                      ? `Added ${formatUsdCents(result.amountCents)} to your balance.`
                      : "Your credits have been added."
                    : `Your ${result.plan ? result.plan.replaceAll("_", " ") : "paid"} pass is now active.`}
                </p>
              </div>

              {typeof result.creditBalanceCents === "number" && (
                <div className="rounded-xl border border-border/70 bg-muted/30 px-4 py-4">
                  <p className="text-xs text-muted-foreground">
                    Available credit balance
                  </p>
                  <p className="mt-1 font-mono text-3xl font-semibold tracking-tight tabular-nums text-foreground">
                    {formatUsdCents(result.creditBalanceCents)}
                  </p>
                </div>
              )}

              <p className="font-mono text-xs tabular-nums text-muted-foreground">
                Redirecting to billing in {countdown}s...
              </p>
            </div>
          )}

          {result.phase === "pending" && (
            <div className="space-y-4">
              {checking ? (
                <Loader2 className="mx-auto size-5 animate-spin text-muted-foreground" />
              ) : null}
              <div className="space-y-1.5">
                <h1 className="text-lg font-semibold tracking-tight">
                  Payment not yet confirmed
                </h1>
                <p className="text-xs text-muted-foreground">
                  {checking
                    ? "Checking your original checkout. Transfers may take longer to confirm."
                    : "Automatic checks have paused. Check this payment again when ready."}{" "}
                  Do not pay again if you already submitted a payment.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                className="w-full rounded-lg"
                disabled={checking}
                onClick={recheck}
              >
                Check payment again
              </Button>
              <Button
                asChild
                variant="outline"
                size="sm"
                className="w-full rounded-lg"
              >
                <Link href="/settings/billing">Go to Billing</Link>
              </Button>
            </div>
          )}

          {result.phase === "failed" && (
            <div className="space-y-4">
              <AlertCircle className="mx-auto size-5 text-destructive" />
              <h1 className="text-lg font-semibold">
                Checkout {result.status.replaceAll("_", " ")}
              </h1>
              <p className="text-xs text-muted-foreground">
                This checkout did not confirm a successful credit grant. Review
                your billing or contact support if you believe you paid. Do not
                pay again while the original payment is unresolved.
              </p>
              <Button
                type="button"
                disabled={checking}
                onClick={recheck}
                size="sm"
                className="w-full rounded-lg"
              >
                Check payment again
              </Button>
              <Button
                asChild
                variant="outline"
                size="sm"
                className="w-full rounded-lg"
              >
                <Link href="/settings/billing">Return to Billing</Link>
              </Button>
            </div>
          )}

          {result.phase === "error" && (
            <div className="space-y-4">
              <AlertCircle
                className="mx-auto size-5 text-destructive"
                strokeWidth={1.5}
              />
              <div className="space-y-1.5">
                <h1 className="text-lg font-semibold tracking-tight">
                  Payment issue
                </h1>
                <p className="text-xs text-muted-foreground">
                  {result.message} Do not pay again while the original payment
                  is unresolved.
                </p>
              </div>
              {checkoutId && !result.retryable ? (
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className="w-full rounded-lg"
                >
                  <Link
                    href={`/login?next=${encodeURIComponent(`/billing/callback?checkout_id=${encodeURIComponent(checkoutId)}`)}`}
                  >
                    Sign in and verify
                  </Link>
                </Button>
              ) : null}
              {checkoutId ? (
                <Button
                  type="button"
                  disabled={checking}
                  onClick={recheck}
                  size="sm"
                  className="w-full rounded-lg"
                >
                  Check payment again
                </Button>
              ) : null}
              <Button
                asChild
                variant="outline"
                size="sm"
                className="w-full rounded-lg"
              >
                <Link href="/settings/billing">Return to Billing</Link>
              </Button>
            </div>
          )}
          {checkoutId && result.phase !== "success" ? (
            <p className="mt-6 break-all text-xs text-muted-foreground">
              Checkout reference for support: {checkoutId}
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

export default function BillingCallbackPage() {
  return (
    <Suspense fallback={<EntryLoadingScreen label="Confirming payment..." />}>
      <BillingCallbackInner />
    </Suspense>
  );
}
