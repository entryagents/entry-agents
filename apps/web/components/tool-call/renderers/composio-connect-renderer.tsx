"use client";

import {
  CheckCircle2,
  ExternalLink,
  Loader2,
  Plug,
  Search,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ToolRenderState } from "@/app/lib/render-tool";
import type { WebAgentUIToolPart } from "@/app/types";
import { ToolkitBrandIcon } from "@/components/toolkit-icons";
import { ToolLayout } from "../tool-layout";

const COMPOSIO_TOOLS = new Set([
  "COMPOSIO_SEARCH_TOOLS",
  "COMPOSIO_GET_TOOL_SCHEMAS",
  "COMPOSIO_MANAGE_CONNECTIONS",
  "COMPOSIO_WAIT_FOR_CONNECTIONS",
  "COMPOSIO_MULTI_EXECUTE_TOOL",
  "COMPOSIO_MULTI_EXECUTE",
]);

const APP_DISPLAY_NAMES: Record<string, string> = {
  gmail: "Gmail",
  github: "GitHub",
  gitlab: "GitLab",
  vercel: "Vercel",
  rimbra: "Rimbra",
  cloudflare: "Cloudflare",
  neon: "Neon",
  supabase: "Supabase",
  slack: "Slack",
  linear: "Linear",
  notion: "Notion",
  googlecalendar: "Google Calendar",
  googledrive: "Google Drive",
  googledocs: "Google Docs",
  googlesheets: "Google Sheets",
  figma: "Figma",
  jira: "Jira",
  discord: "Discord",
  stripe: "Stripe",
  hubspot: "HubSpot",
  airtable: "Airtable",
  salesforce: "Salesforce",
  resend: "Resend",
  whatsapp: "WhatsApp",
  intercom: "Intercom",
  mailchimp: "Mailchimp",
  sentry: "Sentry",
  outlook: "Outlook",
  microsoft_teams: "Microsoft Teams",
  zoom: "Zoom",
  trello: "Trello",
  asana: "Asana",
  clickup: "ClickUp",
  monday: "Monday.com",
  dropbox: "Dropbox",
  zendesk: "Zendesk",
  calendly: "Calendly",
  youtube: "YouTube",
  reddit: "Reddit",
  linkedin: "LinkedIn",
  bitbucket: "Bitbucket",
  confluence: "Confluence",
  pagerduty: "PagerDuty",
};

function formatAppDisplayName(slug: string): string {
  const clean = slug.trim().toLowerCase();
  if (!clean || clean === "integration" || clean === "composio") {
    return "App";
  }
  return (
    APP_DISPLAY_NAMES[clean] ??
    clean
      .split(/[_-]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ")
  );
}

function parseSlugAndAction(toolSlug: string): {
  slug: string | null;
  actionLabel: string;
} {
  const trimmed = toolSlug.trim();
  if (!trimmed) return { slug: null, actionLabel: "" };
  const parts = trimmed.split("_").filter(Boolean);
  if (parts.length < 2) {
    return { slug: null, actionLabel: trimmed };
  }
  const rawPrefix = parts[0]!.toLowerCase();
  // Handle two-word prefixes like MICROSOFT_TEAMS_* or GOOGLE_CALENDAR_*
  const twoWord = `${rawPrefix}_${parts[1]!.toLowerCase()}`;
  const isTwoWord = twoWord in APP_DISPLAY_NAMES;
  const slug = isTwoWord ? twoWord : rawPrefix;
  const actionWords = isTwoWord ? parts.slice(2) : parts.slice(1);
  const actionLabel =
    actionWords.length > 0
      ? actionWords
          .map((w, idx) =>
            idx === 0
              ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
              : w.toLowerCase(),
          )
          .join(" ")
      : trimmed;
  return { slug, actionLabel };
}

export function isComposioMetaTool(toolName: string): boolean {
  return COMPOSIO_TOOLS.has(toolName) || toolName.startsWith("COMPOSIO_");
}

export function resolveComposioToolCall(
  toolName: string,
  part: WebAgentUIToolPart,
): {
  effectiveToolName: string;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
} | null {
  const rawInput =
    typeof part.input === "object" && part.input !== null
      ? (part.input as Record<string, unknown>)
      : {};
  const rawOutput =
    part.state === "output-available" &&
    typeof part.output === "object" &&
    part.output !== null
      ? (part.output as Record<string, unknown>)
      : null;

  let effectiveToolName = toolName;
  let input = rawInput;
  let output = rawOutput;

  if (toolName === "tool_call" && typeof rawInput.tool === "string") {
    effectiveToolName = rawInput.tool;
    if (
      typeof rawInput.arguments === "object" &&
      rawInput.arguments !== null &&
      !Array.isArray(rawInput.arguments)
    ) {
      input = rawInput.arguments as Record<string, unknown>;
    } else if (
      typeof rawInput.input === "object" &&
      rawInput.input !== null &&
      !Array.isArray(rawInput.input)
    ) {
      input = rawInput.input as Record<string, unknown>;
    }
    if (
      rawOutput &&
      typeof rawOutput.result === "object" &&
      rawOutput.result !== null &&
      !Array.isArray(rawOutput.result)
    ) {
      output = rawOutput.result as Record<string, unknown>;
    }
  }

  if (!isComposioMetaTool(effectiveToolName)) {
    return null;
  }

  return { effectiveToolName, input, output };
}

export interface ComposioToolRendererProps {
  part: WebAgentUIToolPart;
  state: ToolRenderState;
  toolName: string;
  onApprove?: (id: string) => void;
  onDeny?: (id: string, reason?: string) => void;
}

/**
 * Clean standalone authorization prompt card modeled after AskUserQuestion:
 * - Real app brand logo (zero Composio branding)
 * - Calm hairline card with primary Connect + secondary Skip buttons
 * - Automatically detects completion when user returns and triggers
 *   chat auto-continue (`entry:composio-connect-completed`).
 */
function IntegrationConnectCard({
  toolkit,
  alias,
  actionHint,
  connectLinkUrl,
  initialConnected,
  errorMessage,
}: {
  toolkit: string;
  alias?: string | null;
  actionHint?: string | null;
  connectLinkUrl?: string | null;
  initialConnected: boolean;
  errorMessage?: string | null;
}) {
  const [liveConnected, setLiveConnected] = useState(initialConnected);
  const [deniedByUser, setDeniedByUser] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(
    errorMessage ?? null,
  );
  const autoContinuedRef = useRef(false);

  const appName = formatAppDisplayName(toolkit);

  const verifyConnection = useCallback(async () => {
    if (!toolkit || toolkit === "integration") return;
    try {
      const res = await fetch(
        `/api/composio/toolkits?q=${encodeURIComponent(toolkit)}`,
        { cache: "no-store" },
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        toolkits?: Array<{ slug: string; isConnected: boolean }>;
      };
      const found = data.toolkits?.find(
        (t) => t.slug.toLowerCase() === toolkit.toLowerCase(),
      );
      if (found?.isConnected) {
        setLiveConnected(true);
        if (!autoContinuedRef.current && typeof window !== "undefined") {
          autoContinuedRef.current = true;
          window.dispatchEvent(
            new CustomEvent("entry:composio-connect-completed", {
              detail: { toolkit },
            }),
          );
        }
      }
    } catch {
      // Ignore transient verification errors
    }
  }, [toolkit]);

  useEffect(() => {
    if (liveConnected || deniedByUser || localError) return;
    void verifyConnection();
    const onFocusOrVisible = () => {
      if (
        typeof document === "undefined" ||
        document.visibilityState === "visible"
      ) {
        void verifyConnection();
      }
    };
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [deniedByUser, liveConnected, localError, verifyConnection]);

  async function handleConnectClick() {
    if (connectLinkUrl) {
      window.location.assign(connectLinkUrl);
      return;
    }
    setConnecting(true);
    setLocalError(null);
    try {
      const returnPath =
        typeof window !== "undefined"
          ? window.location.pathname
          : "/settings/connections";
      const res = await fetch("/api/composio/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "connect",
          toolkit,
          returnPath,
        }),
      });
      const data = (await res.json()) as {
        redirectUrl?: string;
        error?: string;
      };
      if (res.ok && data.redirectUrl) {
        window.location.assign(data.redirectUrl);
      } else {
        setLocalError(data.error ?? `Unable to start ${appName} connection`);
      }
    } catch {
      setLocalError(`Could not reach server to connect ${appName}`);
    } finally {
      setConnecting(false);
    }
  }

  function handleSkip() {
    setDeniedByUser(true);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("entry:composio-connect-denied", {
          detail: { toolkit },
        }),
      );
    }
  }

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border/70 bg-card text-xs">
      <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background">
            <ToolkitBrandIcon slug={toolkit} className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate font-medium text-foreground">
                {liveConnected
                  ? `${appName} connected`
                  : deniedByUser
                    ? `${appName} skipped`
                    : `Connect ${appName}`}
              </span>
              {alias ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {alias}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        {liveConnected ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="size-3.5" strokeWidth={1.6} />
            <span>Connected</span>
          </span>
        ) : deniedByUser ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
            <XCircle className="size-3.5" strokeWidth={1.5} />
            <span>Skipped</span>
          </span>
        ) : (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            Paused until connected
          </span>
        )}
      </div>

      <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="leading-relaxed text-muted-foreground">
          {localError
            ? localError
            : liveConnected
              ? `${appName} is authorized. Continuing your task automatically.`
              : deniedByUser
                ? `Continuing without ${appName}.`
                : actionHint
                  ? `Connect your ${appName} account to run ${actionHint}. The agent will resume automatically once connected.`
                  : `Connect your ${appName} account so the agent can continue this task automatically.`}
        </p>

        {!liveConnected && !deniedByUser ? (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void handleConnectClick()}
              disabled={connecting}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {connecting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <ExternalLink className="size-3.5" strokeWidth={1.5} />
              )}
              <span>{connecting ? "Connecting" : `Connect ${appName}`}</span>
            </button>
            <button
              type="button"
              onClick={handleSkip}
              className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-border/70 bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              Skip
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function ComposioToolRenderer({
  part,
  state,
  toolName,
  onApprove,
  onDeny,
}: ComposioToolRendererProps) {
  const resolved = resolveComposioToolCall(toolName, part);
  const effectiveToolName = resolved?.effectiveToolName ?? toolName;
  const input = resolved?.input ?? {};
  const output = resolved?.output ?? null;

  const rawToolkit =
    (typeof output?.toolkit === "string" && output.toolkit) ||
    (typeof input.toolkit === "string" && input.toolkit) ||
    "";

  // 1. Connection / OAuth prompt -> render clean standalone Connect card
  if (effectiveToolName === "COMPOSIO_MANAGE_CONNECTIONS") {
    const isErrorResult = output?.action === "error";
    const errorMessage =
      isErrorResult && typeof output?.message === "string"
        ? output.message
        : null;
    const connectLinkUrl =
      typeof output?.connectLinkUrl === "string" ? output.connectLinkUrl : null;
    const alias = typeof output?.alias === "string" ? output.alias : null;
    const alreadyConnected =
      !isErrorResult &&
      (output?.isConnected === true ||
        (typeof output?.status === "string" &&
          output.status.toUpperCase() === "ACTIVE"));

    // Once already connected and done, collapse to a quiet 1-line tool row.
    if (alreadyConnected && part.state === "output-available") {
      return (
        <ToolLayout
          icon={<ToolkitBrandIcon slug={rawToolkit} className="size-3.5" />}
          name={formatAppDisplayName(rawToolkit)}
          summary="Connected"
          meta="Done"
          state={state}
          onApprove={onApprove}
          onDeny={onDeny}
        />
      );
    }

    return (
      <IntegrationConnectCard
        toolkit={rawToolkit || "integration"}
        alias={alias}
        connectLinkUrl={connectLinkUrl}
        initialConnected={alreadyConnected}
        errorMessage={errorMessage}
      />
    );
  }

  // 2. Tool search / schema lookup -> show target app icon when known, never Composio
  if (
    effectiveToolName === "COMPOSIO_SEARCH_TOOLS" ||
    effectiveToolName === "COMPOSIO_GET_TOOL_SCHEMAS"
  ) {
    const query = typeof input.query === "string" ? input.query : "";
    const firstToolkit =
      rawToolkit ||
      (Array.isArray(input.toolkits) && typeof input.toolkits[0] === "string"
        ? input.toolkits[0]
        : "");
    const firstToolSlug =
      Array.isArray(input.tools) && typeof input.tools[0] === "string"
        ? input.tools[0]
        : "";
    const parsedFromSlug = firstToolSlug
      ? parseSlugAndAction(firstToolSlug)
      : { slug: null, actionLabel: "" };
    const iconSlug = firstToolkit || parsedFromSlug.slug;

    return (
      <ToolLayout
        icon={
          iconSlug ? (
            <ToolkitBrandIcon slug={iconSlug} className="size-3.5 shrink-0" />
          ) : (
            <Search className="h-3.5 w-3.5" />
          )
        }
        name={iconSlug ? formatAppDisplayName(iconSlug) : "Search apps"}
        summary={
          query ||
          parsedFromSlug.actionLabel ||
          (effectiveToolName === "COMPOSIO_GET_TOOL_SCHEMAS"
            ? "Inspect actions"
            : "Find tools")
        }
        meta={part.state === "output-available" ? "Done" : undefined}
        state={state}
        expandedContent={
          output ? (
            <pre className="mt-1.5 max-h-60 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] text-muted-foreground">
              {JSON.stringify(output, null, 2)}
            </pre>
          ) : undefined
        }
        onApprove={onApprove}
        onDeny={onDeny}
      />
    );
  }

  // 3. Direct integration execution -> show the actual app's logo, name, and human action!
  const toolsList = Array.isArray(input.tools)
    ? input.tools
        .map((t) =>
          typeof t === "object" && t !== null && "toolSlug" in t
            ? String((t as { toolSlug: unknown }).toolSlug)
            : "",
        )
        .filter(Boolean)
    : [];

  const parsedActions = toolsList.map(parseSlugAndAction);
  const resolvedSlug = parsedActions[0]?.slug || rawToolkit || "";
  const humanSummary =
    parsedActions.length > 0
      ? parsedActions.map((p) => p.actionLabel).join(", ")
      : JSON.stringify(input).slice(0, 60);

  const outputResults = Array.isArray(output?.results)
    ? (output.results as Array<Record<string, unknown>>)
    : [];
  const connectionFailure = outputResults.find((item) => {
    const code = typeof item?.code === "string" ? item.code : "";
    return (
      item?.success === false &&
      (code === "CONNECTION_REQUIRED" ||
        code === "CONNECTION_EXPIRED" ||
        code === "CONNECTION_FAILED" ||
        code === "CONNECTION_INACTIVE")
    );
  });

  if (connectionFailure) {
    const failedToolSlug =
      typeof connectionFailure.toolSlug === "string"
        ? connectionFailure.toolSlug
        : (toolsList[0] ?? "");
    const failedParsed = parseSlugAndAction(failedToolSlug);
    const failedSlug = failedParsed.slug || resolvedSlug || "integration";
    return (
      <IntegrationConnectCard
        toolkit={failedSlug}
        actionHint={failedParsed.actionLabel || humanSummary}
        initialConnected={false}
      />
    );
  }

  return (
    <ToolLayout
      icon={
        resolvedSlug ? (
          <ToolkitBrandIcon slug={resolvedSlug} className="size-3.5 shrink-0" />
        ) : (
          <Plug className="h-3.5 w-3.5" />
        )
      }
      name={resolvedSlug ? formatAppDisplayName(resolvedSlug) : "App"}
      summary={humanSummary}
      meta={part.state === "output-available" ? "Done" : undefined}
      state={state}
      expandedContent={
        output ? (
          <pre className="mt-1.5 max-h-60 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] text-muted-foreground">
            {JSON.stringify(output, null, 2)}
          </pre>
        ) : undefined
      }
      onApprove={onApprove}
      onDeny={onDeny}
    />
  );
}
