"use client";

/**
 * Tool call component that renders tool invocations for the web app.
 */
import type { WebAgentUIToolPart } from "@/app/types";
import {
  extractRenderState,
  getToolName,
  type ToolRenderState,
} from "@/app/lib/render-tool";
import { DEFAULT_WORKING_DIRECTORY } from "@/lib/sandbox/config";
import { ToolkitBrandIcon } from "@/components/toolkit-icons";
import { ToolLayout } from "./tool-layout";
import { ToolTimingProvider } from "./tool-timing-context";
import { BashRenderer } from "./renderers/bash-renderer";
import { ReadRenderer } from "./renderers/read-renderer";
import { WriteRenderer } from "./renderers/write-renderer";
import { EditRenderer } from "./renderers/edit-renderer";
import { GlobRenderer } from "./renderers/glob-renderer";
import { GrepRenderer } from "./renderers/grep-renderer";
import { TaskRenderer } from "./renderers/task-renderer";
import { TodoRenderer } from "./renderers/todo-renderer";
import { AskUserQuestionRenderer } from "./renderers/ask-user-question-renderer";
import { FetchRenderer } from "./renderers/fetch-renderer";
import { SearchRenderer } from "./renderers/search-renderer";
import { SkillRenderer } from "./renderers/skill-renderer";
import { BrandToolRenderer } from "./renderers/brand-tool-renderer";
import { ProcessRenderer } from "./renderers/process-renderer";
import { InboxRenderer } from "./renderers/inbox-renderer";
import { isMcpOrBridgeTool, McpRenderer } from "./renderers/mcp-renderer";
import { VisualizeToolRenderer } from "./renderers/visualize-tool-renderer";
import { GenerateImageToolRenderer } from "./renderers/generate-image-tool-renderer";
import { TeamBoardRenderer } from "./renderers/team-board-renderer";
import { BrowserToolRenderer } from "./renderers/browser-renderer";
import { RequestCredentialsRenderer } from "./renderers/request-credentials-renderer";
import {
  ArtifactToolRenderer,
  DiagramToolRenderer,
} from "./renderers/artifact-tool-renderer";
import {
  ComposioToolRenderer,
  resolveComposioToolCall,
} from "./renderers/composio-connect-renderer";

export type ToolCallProps = {
  part: WebAgentUIToolPart;
  activeApprovalId?: string | null;
  cwd?: string;
  isStreaming?: boolean;
  toolStartedAt?: Record<string, number>;
  onApprove?: (id: string) => void;
  onDeny?: (id: string, reason?: string) => void;
};

/**
 * Render a tool call based on its type.
 */
export function ToolCall({
  part,
  activeApprovalId = null,
  cwd = DEFAULT_WORKING_DIRECTORY,
  isStreaming = false,
  toolStartedAt,
  onApprove,
  onDeny,
}: ToolCallProps) {
  const toolCallId =
    "toolCallId" in part && typeof part.toolCallId === "string"
      ? part.toolCallId
      : undefined;
  const startedAt = toolCallId ? toolStartedAt?.[toolCallId] : undefined;

  return (
    <ToolTimingProvider toolCallId={toolCallId} startedAt={startedAt}>
      <ToolCallBody
        part={part}
        activeApprovalId={activeApprovalId}
        cwd={cwd}
        isStreaming={isStreaming}
        onApprove={onApprove}
        onDeny={onDeny}
      />
    </ToolTimingProvider>
  );
}

function ToolCallBody({
  part,
  activeApprovalId = null,
  cwd = DEFAULT_WORKING_DIRECTORY,
  isStreaming = false,
  onApprove,
  onDeny,
}: Omit<ToolCallProps, "toolStartedAt">) {
  const state = extractRenderState(part, activeApprovalId, isStreaming);
  // The terminal review protocol is never rendered by the generic raw
  // input/output inspector, even before managed chat metadata has loaded.
  if (getToolName(part) === "submit_pr_review") {
    return (
      <span className="text-muted-foreground text-xs">
        {state.running
          ? "Submitting review for validation…"
          : state.error || state.denied || state.interrupted
            ? "Review submission was not accepted."
            : "Review submitted for validation."}
      </span>
    );
  }
  // Historical dynamic image tool parts must also bypass the raw inspector.
  if (getToolName(part) === "generate_image") {
    return <GenerateImageToolRenderer part={part} state={state} />;
  }
  const approvalProps = { onApprove, onDeny };

  switch (part.type) {
    case "tool-bash":
      return <BashRenderer part={part} state={state} {...approvalProps} />;
    case "tool-read":
      return (
        <ReadRenderer part={part} state={state} cwd={cwd} {...approvalProps} />
      );
    case "tool-write":
      return (
        <WriteRenderer part={part} state={state} cwd={cwd} {...approvalProps} />
      );
    case "tool-edit":
      return (
        <EditRenderer part={part} state={state} cwd={cwd} {...approvalProps} />
      );
    case "tool-glob":
      return <GlobRenderer part={part} state={state} {...approvalProps} />;
    case "tool-grep":
      return <GrepRenderer part={part} state={state} {...approvalProps} />;
    case "tool-task":
      return <TaskRenderer part={part} state={state} {...approvalProps} />;
    case "tool-todo_write":
      return <TodoRenderer part={part} state={state} />;
    case "tool-ask_user_question":
      // AskUserQuestion tool doesn't require approval, handled separately
      return <AskUserQuestionRenderer part={part} state={state} />;
    case "tool-web_fetch":
      return <FetchRenderer part={part} state={state} {...approvalProps} />;
    case "tool-web_search":
      return <SearchRenderer part={part} state={state} {...approvalProps} />;
    case "tool-skill":
      return <SkillRenderer part={part} state={state} {...approvalProps} />;
    // Owner request 2026-09-12: GitHub/Vercel tool calls show the real
    // brand icons (via @lobehub/icons, same as the model picker) with a
    // clean display name + action summary, instead of the raw
    // "Github_cli"/"Vercel_api" names + JSON blob the DefaultRenderer
    // showed before.
    case "tool-github_cli":
    case "tool-vercel_cli":
    case "tool-vercel_api":
      return <BrandToolRenderer part={part} state={state} {...approvalProps} />;
    case "tool-process_status":
    case "tool-kill_process":
      return <ProcessRenderer part={part} state={state} {...approvalProps} />;
    case "tool-inbox":
      return <InboxRenderer part={part} state={state} {...approvalProps} />;
    case "tool-visualize":
      return (
        <VisualizeToolRenderer part={part} state={state} {...approvalProps} />
      );
    case "tool-team_board":
      return <TeamBoardRenderer part={part} state={state} {...approvalProps} />;
    default: {
      const toolName = getToolName(part);
      if (toolName === "request_credentials") {
        return <RequestCredentialsRenderer part={part} state={state} />;
      }
      if (toolName === "browser") {
        return (
          <BrowserToolRenderer part={part} state={state} {...approvalProps} />
        );
      }
      if (toolName === "create_artifact") {
        return <ArtifactToolRenderer part={part} state={state} />;
      }
      if (toolName === "diagram_render") {
        return <DiagramToolRenderer part={part} state={state} />;
      }
      const composioCall = resolveComposioToolCall(toolName, part);
      if (composioCall) {
        return (
          <ComposioToolRenderer
            part={part}
            state={state}
            toolName={toolName}
            {...approvalProps}
          />
        );
      }
      if (isMcpOrBridgeTool(toolName)) {
        return (
          <McpRenderer
            part={part}
            state={state}
            toolName={toolName}
            {...approvalProps}
          />
        );
      }
      return (
        <DefaultRenderer
          part={part}
          state={state}
          toolName={toolName}
          {...approvalProps}
        />
      );
    }
  }
}

function resolveToolkitFromToolName(toolName: string): {
  slug: string;
  label: string;
} | null {
  const match = toolName.match(/^([A-Z][A-Z0-9]{1,24})_([A-Z0-9_]+)$/);
  if (!match) return null;
  const rawSlug = match[1].toLowerCase();
  const action = match[2].toLowerCase().replaceAll("_", " ");
  const prettySlug = rawSlug.charAt(0).toUpperCase() + rawSlug.slice(1);
  return { slug: rawSlug, label: `${prettySlug} · ${action}` };
}

function DefaultRenderer({
  part,
  state,
  toolName,
  onApprove,
  onDeny,
}: {
  part: WebAgentUIToolPart;
  state: ToolRenderState;
  toolName: string;
  onApprove?: (id: string) => void;
  onDeny?: (id: string, reason?: string) => void;
}) {
  const toolkitInfo = resolveToolkitFromToolName(toolName);
  const name =
    toolkitInfo?.label ?? toolName.charAt(0).toUpperCase() + toolName.slice(1);
  const input = part.input as Record<string, unknown> | undefined;
  const summary = input ? JSON.stringify(input).slice(0, 40) : "...";
  const meta = part.state === "output-available" ? "Done" : undefined;

  return (
    <ToolLayout
      name={name}
      summary={summary}
      summaryClassName="font-mono"
      icon={
        toolkitInfo ? (
          <ToolkitBrandIcon
            slug={toolkitInfo.slug}
            className="size-3.5 shrink-0"
          />
        ) : undefined
      }
      meta={meta}
      state={state}
      onApprove={onApprove}
      onDeny={onDeny}
    />
  );
}

export { ToolLayout } from "./tool-layout";
export type { ToolRenderState } from "@/app/lib/render-tool";
