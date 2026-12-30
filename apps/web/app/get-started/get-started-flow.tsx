"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Check, Github, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSession } from "@/hooks/use-session";
import { authClient } from "@/lib/auth/client";
import { sanitizeInternalRedirect } from "@/lib/redirect-safety";
import { Logo } from "@/components/landing/logo";

type StepId = 1 | 2;

export function GetStartedFlow() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    session,
    loading: sessionLoading,
    error: sessionError,
    hasGitHubAccount,
    hasGitHubInstallations,
  } = useSession();
  const isGitHubReconnect = searchParams.get("step") === "github";
  const redirectPath = sanitizeInternalRedirect(
    searchParams.get("next"),
    "/chats",
  );
  const [activeStep, setActiveStep] = useState<StepId>(
    isGitHubReconnect ? 2 : 1,
  );
  const [completedSteps, setCompletedSteps] = useState<Set<StepId>>(
    () => new Set(isGitHubReconnect ? [1] : []),
  );

  const advanceFocus = useRef(false);
  const githubStepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (activeStep === 2 && advanceFocus.current) {
      advanceFocus.current = false;
      githubStepRef.current?.focus();
    }
  }, [activeStep]);

  const markComplete = useCallback((step: StepId) => {
    setCompletedSteps((prev) => new Set([...prev, step]));
    if (step < 2) {
      advanceFocus.current = true;
      setActiveStep((step + 1) as StepId);
    }
  }, []);

  const canOpenStep = (step: StepId): boolean => {
    if (step === 1) return true;
    for (let i = 1; i < step; i++) {
      if (!completedSteps.has(i as StepId)) return false;
    }
    return true;
  };

  const handleStepClick = (step: StepId) => {
    if (canOpenStep(step)) {
      setActiveStep(step);
    }
  };

  const steps: { id: StepId; title: string }[] = [
    { id: 1, title: "Account" },
    { id: 2, title: "GitHub" },
  ];

  return (
    <main className="landing min-h-dvh bg-(--l-bg) text-(--l-fg)">
      <div className="mx-auto flex min-h-dvh w-full max-w-[488px] flex-col px-6 py-6 sm:px-8 sm:py-8">
        <header className="flex items-center">
          <Logo showBeta />
        </header>
        <div className="w-full py-10 sm:my-auto sm:py-16">
          <div className="mb-6">
            <p className="mb-2 text-xs font-medium tabular-nums text-(--l-fg-2)">
              Step {activeStep} of 2
            </p>
            <h1 className="font-display text-[1.75rem] font-semibold leading-[1.1] tracking-[-0.035em]">
              Set up Entry
            </h1>
          </div>

          <nav
            aria-label="Setup progress"
            className="mb-5 grid grid-cols-2 gap-2"
          >
            {steps.map((step) => {
              const isActive = activeStep === step.id;
              const isCompleted = completedSteps.has(step.id);
              return (
                <button
                  key={step.id}
                  type="button"
                  onClick={() => handleStepClick(step.id)}
                  ref={step.id === 2 ? githubStepRef : undefined}
                  aria-expanded={isActive}
                  aria-controls={`onboarding-step-${step.id}`}
                  aria-current={isActive ? "step" : undefined}
                  disabled={!canOpenStep(step.id)}
                  className={`flex min-h-10 items-center gap-1.5 rounded-lg border px-2.5 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--l-fg) disabled:cursor-not-allowed ${isActive ? "border-(--l-fg) bg-(--l-surface) text-(--l-fg)" : "border-(--l-border) text-(--l-fg-2)"}`}
                >
                  {isCompleted ? (
                    <>
                      <Check aria-hidden="true" className="size-3.5 shrink-0" />
                      <span className="sr-only">Complete</span>
                    </>
                  ) : (
                    <span className="tabular-nums">{step.id}.</span>
                  )}
                  <span>{step.title}</span>
                  {step.id === 2 && (
                    <span className="ml-auto text-[10px] font-normal">
                      Optional
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {steps.map((step) => (
            <section
              key={step.id}
              id={`onboarding-step-${step.id}`}
              aria-label={step.title}
              hidden={activeStep !== step.id}
              inert={activeStep !== step.id}
            >
              {!session?.user && (sessionError || !sessionLoading) ? (
                <div className="space-y-3">
                  <p role="alert" className="text-sm text-(--l-fg-2)">
                    Couldn’t load your account.
                  </p>
                  <Button
                    onClick={() => window.location.reload()}
                    size="sm"
                    className={primaryAction}
                  >
                    Retry
                  </Button>
                </div>
              ) : step.id === 1 ? (
                <EntryAccountStep
                  session={session}
                  loading={sessionLoading}
                  onComplete={() => markComplete(1)}
                />
              ) : (
                <GitHubConnectStep
                  loading={sessionLoading}
                  hasGitHubAccount={hasGitHubAccount}
                  hasGitHubInstallations={hasGitHubInstallations}
                  forceReconnect={isGitHubReconnect}
                  connectionDisabled={false}
                  redirectPath={redirectPath}
                  onComplete={() => {
                    markComplete(2);
                    router.push(redirectPath);
                  }}
                />
              )}
            </section>
          ))}
        </div>
      </div>
    </main>
  );
}

const primaryAction =
  "h-9 gap-2 rounded-lg bg-(--l-btn-bg) px-4 text-(--l-btn-fg) hover:bg-(--l-btn-bg) hover:opacity-90";
const secondaryAction =
  "h-9 rounded-lg px-3 text-(--l-fg-2) hover:bg-(--l-surface-3) hover:text-(--l-fg)";

// step 1: entry account (display only)

function EntryAccountStep({
  session,
  loading,
  onComplete,
}: {
  session: ReturnType<typeof useSession>["session"];
  loading: boolean;
  onComplete: () => void;
}) {
  if (loading) {
    return (
      <div role="status">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-10 w-full rounded bg-(--l-surface-3) motion-reduce:animate-none" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between rounded-lg border border-(--l-border) bg-(--l-surface) px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-3">
          {session?.user?.avatar ? (
            <Image
              src={session.user.avatar}
              alt=""
              width={32}
              height={32}
              className="size-8 shrink-0 rounded-full bg-(--l-surface-3)"
            />
          ) : (
            <div className="size-8 shrink-0 rounded-full bg-(--l-surface-3)" />
          )}
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p className="text-sm font-medium text-(--l-fg)">
              {session?.user?.name ??
                session?.user?.username ??
                "Entry account"}
            </p>
            {session?.user?.email && (
              <p className="text-xs text-(--l-fg-2)">{session.user.email}</p>
            )}
          </div>
        </div>
      </div>
      <Button size="sm" onClick={onComplete} className={primaryAction}>
        Continue
      </Button>
    </div>
  );
}

// step 2: github connect

function GitHubConnectStep({
  loading,
  hasGitHubAccount,
  hasGitHubInstallations,
  forceReconnect,
  connectionDisabled,
  redirectPath,
  onComplete,
}: {
  loading: boolean;
  hasGitHubAccount: boolean;
  hasGitHubInstallations: boolean;
  forceReconnect: boolean;
  connectionDisabled: boolean;
  redirectPath: string;
  onComplete: () => void;
}) {
  const [isLinking, setIsLinking] = useState(false);
  const isConnected =
    !forceReconnect && hasGitHubAccount && hasGitHubInstallations;
  const shouldShowInstallStep =
    !forceReconnect && hasGitHubAccount && !hasGitHubInstallations;
  const githubInstallHref = `/api/github/app/install?next=${encodeURIComponent(redirectPath)}`;
  const githubPostLinkCallback = `/api/github/post-link?next=${encodeURIComponent(redirectPath)}`;

  if (loading) {
    return (
      <div role="status">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-10 w-full rounded bg-(--l-surface-3) motion-reduce:animate-none" />
      </div>
    );
  }

  if (connectionDisabled) {
    return (
      <div className="space-y-3">
        <p className="text-xs text-(--l-fg-2)">
          You can start chats without connecting GitHub.
        </p>
        <Button size="sm" onClick={onComplete} className={primaryAction}>
          Continue without GitHub
        </Button>
      </div>
    );
  }

  if (isConnected) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between rounded-lg border border-(--l-border) bg-(--l-surface) px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-(--l-surface-3)">
              <Github aria-hidden="true" className="size-4 text-(--l-fg-2)" />
            </div>
            <p className="text-sm font-medium text-(--l-fg)">
              GitHub connected
            </p>
          </div>
          <Check
            aria-hidden="true"
            className="size-4 shrink-0 text-(--l-fg-2)"
            strokeWidth={2.5}
          />
        </div>
        <Button size="sm" onClick={onComplete} className={primaryAction}>
          Get Started
        </Button>
      </div>
    );
  }

  if (shouldShowInstallStep) {
    // linked but no app installed
    return (
      <div className="space-y-3">
        <p className="text-xs text-(--l-fg-2)">
          Install the GitHub App for repository access.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild className={primaryAction}>
            <Link href={githubInstallHref}>
              <Github className="size-4" />
              Install GitHub App
            </Link>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onComplete}
            className={secondaryAction}
          >
            Connect later
          </Button>
        </div>
      </div>
    );
  }

  // not linked
  return (
    <div className="space-y-3">
      <p className="text-xs text-(--l-fg-2)">
        {forceReconnect
          ? "Reconnect to restore repository access."
          : "Clone repositories, open PRs and push code. You can connect later in Settings."}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={isLinking}
          aria-busy={isLinking}
          onClick={async () => {
            setIsLinking(true);
            try {
              const result = await authClient.linkSocial({
                provider: "github",
                callbackURL: githubPostLinkCallback,
                errorCallbackURL: githubPostLinkCallback,
              });
              if (result?.error) {
                toast.error(
                  result.error.message || "Failed to connect GitHub account",
                );
                setIsLinking(false);
              }
            } catch (error) {
              toast.error(
                error instanceof Error
                  ? error.message
                  : "Failed to connect GitHub account",
              );
              setIsLinking(false);
            }
          }}
          className={primaryAction}
        >
          {isLinking ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Github className="size-4" />
          )}
          {isLinking
            ? "Connecting…"
            : forceReconnect
              ? "Reconnect GitHub"
              : "Connect GitHub"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onComplete}
          className={secondaryAction}
        >
          Connect later
        </Button>
      </div>
    </div>
  );
}
