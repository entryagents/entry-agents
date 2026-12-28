"use client";

import { isImeComposing } from "@/lib/ime-keyboard";

import "./session-header.css";
import {
  ArrowUpRight,
  Folder,
  GitBranch,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Share2,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useSessionLayout } from "@/app/sessions/[sessionId]/session-layout-context";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSidebar } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useGitPanel } from "./git-panel-context";

/**
 * Inline-editable session title ported 1:1 from Sable's `TitleName`.
 * Plain text at rest with soft hover highlight; double-click or keyboard Enter/Space opens rename.
 */
function TitleName({
  sessionId,
  title,
  onRename,
}: {
  sessionId: string;
  title: string;
  onRename: (nextTitle: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const committedRef = useRef(false);

  const commit = useCallback(async () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = value.trim();
    setEditing(false);
    if (!trimmed || trimmed === title) {
      setValue(title);
      return;
    }
    try {
      await onRename(trimmed);
    } catch {
      setValue(title);
      toast.error("Failed to rename session");
    }
  }, [value, title, onRename]);

  const startEdit = useCallback(() => {
    committedRef.current = false;
    setValue(title);
    setEditing(true);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [title]);

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        aria-label="Session title"
        className="topbar-name topbar-name-input"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            committedRef.current = true;
            setValue(title);
            setEditing(false);
            requestAnimationFrame(() => titleButtonRef.current?.focus());
          }
        }}
      />
    );
  }

  return (
    <button
      ref={titleButtonRef}
      key={sessionId}
      type="button"
      className="topbar-name truncate"
      onDoubleClick={startEdit}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          startEdit();
        }
      }}
    >
      {title}
    </button>
  );
}

/**
 * 1:1 Sable `Topbar` implementation for Entry session headers:
 * - Left: Sidebar toggle, active model provider mark, inline-renamable session title,
 *   and plain folder/branch crumbs.
 * - Right: Desktop-only context meter slot and Work Panel toggle.
 */
export function SessionHeader() {
  const { state, openMobile, isMobile, toggleSidebar } = useSidebar();
  const sidebarOpen = isMobile ? openMobile : state === "expanded";
  const {
    gitPanelOpen,
    setGitPanelOpen,
    setActiveWorkspaceTab,
    hasActionNeeded,
    changesCount,
    hasCommittedChanges,
    headerActionsRef,
    setShareRequested,
  } = useGitPanel();
  const { session, renameSessionTitle } = useSessionLayout();
  const sourceHref =
    session.kind === "pr_review" && session.repoOwner && session.repoName
      ? `/github/${encodeURIComponent(session.repoOwner)}/${encodeURIComponent(session.repoName)}?tab=reviews`
      : session.kind === "automation"
        ? "/automations"
        : null;

  const openGitPanel = useCallback(() => {
    const defaultTab = session.prNumber
      ? "review"
      : hasActionNeeded || hasCommittedChanges || changesCount > 0
        ? "review"
        : "files";
    setActiveWorkspaceTab(defaultTab);
    setGitPanelOpen(true);
  }, [
    session.prNumber,
    hasActionNeeded,
    hasCommittedChanges,
    changesCount,
    setGitPanelOpen,
    setActiveWorkspaceTab,
  ]);

  const handleGitPanelToggle = useCallback(() => {
    if (session.archivedReview) return;
    if (gitPanelOpen) {
      setGitPanelOpen(false);
      return;
    }
    openGitPanel();
  }, [gitPanelOpen, openGitPanel, session.archivedReview, setGitPanelOpen]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const isGitPanelShortcut =
        event.code === "KeyB" &&
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey;

      if (!isGitPanelShortcut || event.repeat) {
        return;
      }

      event.preventDefault();
      handleGitPanelToggle();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleGitPanelToggle]);

  return (
    <header className="sable-topbar">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="topbar-icon-btn"
            onClick={toggleSidebar}
            aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          >
            <PanelLeft size={16} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {sidebarOpen ? "Hide sidebar" : "Show sidebar"} · ⌘B
        </TooltipContent>
      </Tooltip>

      <div className="topbar-title">
        <TitleName
          key={session.id}
          sessionId={session.id}
          title={session.title}
          onRename={renameSessionTitle}
        />

        {(session.repoName || session.branch) && (
          <span className="topbar-crumb hidden lg:inline-flex">
            {session.repoName && (
              <span className="topbar-crumb-item">
                <Folder size={13} strokeWidth={1.6} aria-hidden="true" />
                <span className="truncate">{session.repoName}</span>
              </span>
            )}

            {session.branch && (
              <span className="topbar-crumb-item">
                <GitBranch size={13} strokeWidth={1.6} aria-hidden="true" />
                <span className="truncate">{session.branch}</span>
              </span>
            )}
          </span>
        )}
      </div>

      <div className="topbar-actions">
        <div
          ref={headerActionsRef}
          className="topbar-actions-slot inline-flex"
        />

        {(session.kind === "pr_review" || session.kind === "automation") && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="topbar-icon-btn opacity-70 hover:opacity-100"
                aria-label="More chat options"
              >
                <MoreHorizontal
                  size={15}
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="entry-workspace-menu w-44"
            >
              {sourceHref && (
                <DropdownMenuItem asChild>
                  <Link href={sourceHref}>
                    <ArrowUpRight className="mr-2 size-3.5" strokeWidth={1.5} />
                    {session.kind === "pr_review"
                      ? "Open PR reviews"
                      : "Open automations"}
                  </Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => setShareRequested(true)}>
                <Share2 className="mr-2 size-3.5" strokeWidth={1.5} />
                Share chat
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {!session.archivedReview && (
          <span
            className="topbar-panel"
            data-away={gitPanelOpen || undefined}
            inert={gitPanelOpen && !isMobile ? true : undefined}
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="topbar-icon-btn opacity-70 hover:opacity-100"
                  data-active={gitPanelOpen ? "true" : undefined}
                  onClick={handleGitPanelToggle}
                  aria-label={
                    gitPanelOpen ? "Hide workspace" : "Show workspace"
                  }
                >
                  <PanelRight size={15} strokeWidth={1.6} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {gitPanelOpen ? "Hide workspace" : "Show workspace"}
              </TooltipContent>
            </Tooltip>
          </span>
        )}
      </div>
    </header>
  );
}
