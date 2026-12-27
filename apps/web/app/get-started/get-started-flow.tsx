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
import { EntryMark } from "@/components/entry-mark";

type StepId = 1 | 2;

function EntryAgentLogo({ className }: { className?: string }) {
  return <EntryMark className={className} />;
}

export function GetStartedFlow() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    session,
    loading: sessionLoading,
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
    { id: 1, title: "Entry Account" },
    { id: 2, title: "Connect GitHub" },
  ];

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      {/* left panel */}
      <div className="flex shrink-0 flex-col justify-between bg-black px-6 py-6 md:w-1/2 md:px-12 md:py-10">
        <div className="flex items-center gap-3">
          <EntryAgentLogo className="size-7 text-white/50" />
          <span className="text-lg font-semibold tracking-tight text-white/50">
            Entry Agents
          </span>
        </div>
        <p className="hidden max-w-sm text-sm leading-relaxed text-zinc-400 md:block">
          Start coding agents in cloud workspaces. Background work can continue
          when you close your tab, subject to your pass and available credits.
        </p>
      </div>

      {/* right panel */}
      <div className="flex flex-1 flex-col bg-zinc-950 px-6 py-8 md:px-10 md:py-10">
        <div className="flex w-full flex-1 flex-col">
          <h1 className="mb-6 text-2xl font-semibold tracking-tight text-white">
            Get Started
          </h1>

          <div className="flex-1">
            {steps.map((step) => {
              const isActive = activeStep === step.id;
              const isCompleted = completedSteps.has(step.id);
              const isLocked = !canOpenStep(step.id);

              return (
                <div key={step.id} className="border-b border-white/10">
                  <button
                    type="button"
                    onClick={() => handleStepClick(step.id)}
                    ref={step.id === 2 ? githubStepRef : undefined}
                    aria-expanded={isActive}
                    aria-controls={`onboarding-step-${step.id}`}
                    aria-current={isActive ? "step" : undefined}
                    disabled={isLocked}
                    className={`flex w-full items-center gap-3 py-4 text-left transition-colors duration-200 disabled:cursor-not-allowed ${
                      isLocked
                        ? "text-zinc-600"
                        : isCompleted
                          ? "text-zinc-400"
                          : isActive
                            ? "text-white"
                            : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <span
                      className={`text-sm tabular-nums ${
                        isLocked
                          ? "text-zinc-700"
                          : isActive
                            ? "text-white"
                            : "text-zinc-500"
                      }`}
                    >
                      {step.id}.
                    </span>
                    <span
                      className={`text-sm font-medium ${isActive ? "text-white" : ""}`}
                    >
                      {step.title}
                    </span>
                    {isCompleted && (
                      <Check
                        className="ml-auto size-4 text-white"
                        strokeWidth={2.5}
                      />
                    )}
                  </button>

                  <div
                    id={`onboarding-step-${step.id}`}
                    inert={!isActive}
                    className={`grid transition-all duration-300 ease-in-out ${
                      isActive
                        ? "grid-rows-[1fr] opacity-100"
                        : "grid-rows-[0fr] opacity-0"
                    }`}
                  >
                    <div className="overflow-hidden">
                      <div className="pb-5">
                        {step.id === 1 && (
                          <EntryAccountStep
                            session={session}
                            loading={sessionLoading}
                            onComplete={() => markComplete(1)}
                          />
                        )}
                        {step.id === 2 && (
                          <GitHubConnectStep
                            session={session}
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
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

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
    return <Skeleton className="h-10 w-full rounded bg-white/5" />;
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-400">
        This account signs you in to Entry. Connecting GitHub repositories is a
        separate, optional step.
      </p>
      <div className="flex items-center justify-between rounded-lg border border-white/10 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-3">
          {session?.user?.avatar ? (
            <Image
              src={session.user.avatar}
              alt=""
              width={32}
              height={32}
              className="size-8 shrink-0 rounded-full bg-zinc-800"
            />
          ) : (
            <div className="size-8 shrink-0 rounded-full bg-zinc-800" />
          )}
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p className="text-sm font-medium text-zinc-200">
              {session?.user?.name ??
                session?.user?.username ??
                "Entry account"}
            </p>
            {session?.user?.email && (
              <p className="text-xs text-zinc-400">{session.user.email}</p>
            )}
          </div>
        </div>
      </div>
      <Button
        size="sm"
        onClick={onComplete}
        className="gap-2 bg-white text-black hover:bg-zinc-200"
      >
        Continue
      </Button>
    </div>
  );
}

// step 2: github connect

function GitHubConnectStep({
  session,
  loading,
  hasGitHubAccount,
  hasGitHubInstallations,
  forceReconnect,
  connectionDisabled,
  redirectPath,
  onComplete,
}: {
  session: ReturnType<typeof useSession>["session"];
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
    return <Skeleton className="h-10 w-full rounded bg-white/5" />;
  }

  if (connectionDisabled) {
    return (
      <div className="space-y-3">
        <p className="text-xs text-zinc-400">
          You can start chats without connecting GitHub.
        </p>
        <Button
          size="sm"
          onClick={onComplete}
          className="gap-2 bg-white text-black hover:bg-zinc-200"
        >
          Continue without GitHub
        </Button>
      </div>
    );
  }

  if (isConnected) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between rounded-lg border border-white/10 px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-3">
            {session?.user?.avatar ? (
              <Image
                src={session.user.avatar}
                alt=""
                width={32}
                height={32}
                className="size-8 shrink-0 rounded-full bg-zinc-800"
              />
            ) : (
              <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-zinc-800">
                <Github className="size-4 text-zinc-400" />
              </div>
            )}
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <p className="text-sm font-medium text-zinc-200">
                GitHub connected
              </p>
              {session?.user?.username && (
                <p className="text-xs text-zinc-400">
                  @{session.user.username}
                </p>
              )}
            </div>
          </div>
          <Check
            className="size-4 shrink-0 text-emerald-400"
            strokeWidth={2.5}
          />
        </div>
        <Button
          size="sm"
          onClick={onComplete}
          className="gap-2 bg-white text-black hover:bg-zinc-200"
        >
          Get Started
        </Button>
      </div>
    );
  }

  if (shouldShowInstallStep) {
    // linked but no app installed
    return (
      <div className="space-y-3">
        <p className="text-xs text-zinc-400">
          GitHub account linked. Install the GitHub App to grant repo access.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            asChild
            variant="outline"
            className="gap-2 border-zinc-700 bg-transparent text-zinc-300 hover:bg-white/5 hover:text-white"
          >
            <Link href={githubInstallHref}>
              <Github className="size-4" />
              Install GitHub App
            </Link>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onComplete}
            className="text-zinc-500 hover:text-zinc-300"
          >
            Skip for now
          </Button>
        </div>
      </div>
    );
  }

  // not linked
  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-400">
        {forceReconnect
          ? "Reconnect your GitHub account to restore repository and installation access."
          : "Connect your GitHub account to clone repos, create PRs, and push code."}
      </p>
      <Button
        variant="outline"
        disabled={isLinking}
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
        className="gap-2 border-zinc-700 bg-transparent text-zinc-300 hover:bg-white/5 hover:text-white"
      >
        {isLinking ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <Github className="size-4" />
        )}
        {forceReconnect ? "Reconnect GitHub" : "Connect GitHub"}
      </Button>
      <div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onComplete}
          className="h-auto min-h-8 whitespace-normal px-0 text-left text-zinc-400 hover:bg-transparent hover:text-zinc-300"
        >
          Skip for now &ndash; connect GitHub later from Settings
        </Button>
      </div>
    </div>
  );
}
