"use client";

import {
  AtSign,
  ChevronRight,
  ChevronsDownUp,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FileSuggestion } from "@/app/api/sessions/[sessionId]/files/route";
import { highlightSegments } from "@/app/sessions/[sessionId]/chats/[chatId]/workspace/sable-rail-helpers";
import { FileTypeIcon } from "@/components/file-type-icons";
import {
  WORKSPACE_CAPACITY_FOLLOW_UP,
  WORKSPACE_CAPACITY_TITLE,
} from "@/components/sandbox/workspace-admission-presentation";
import type { DiffFile } from "@/lib/diff/compute-diff";
import { cn } from "@/lib/utils";

interface TreeNode {
  name: string;
  path: string;
  isDirectory: boolean;
  children: Map<string, TreeNode>;
}

interface FlatTreeRow {
  node: TreeNode;
  depth: number;
  parentPath: string | null;
}

function buildFileTree(files: FileSuggestion[]): TreeNode {
  const root: TreeNode = {
    name: "root",
    path: "",
    isDirectory: true,
    children: new Map(),
  };

  for (const item of files) {
    const cleanPath = item.value.endsWith("/")
      ? item.value.slice(0, -1)
      : item.value;
    if (!cleanPath) continue;

    const parts = cleanPath.split("/");
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;

      const isLast = i === parts.length - 1;
      const isDir = !isLast || item.isDirectory;
      const currentPath = parts.slice(0, i + 1).join("/");

      if (!current.children.has(part)) {
        current.children.set(part, {
          name: part,
          path: isDir ? `${currentPath}/` : currentPath,
          isDirectory: isDir,
          children: new Map(),
        });
      }
      const nextNode = current.children.get(part);
      if (nextNode) {
        current = nextNode;
      }
    }
  }

  return root;
}

function sortChildren(node: TreeNode): TreeNode[] {
  return Array.from(node.children.values()).sort((a, b) => {
    if (a.isDirectory && !b.isDirectory) return -1;
    if (!a.isDirectory && b.isDirectory) return 1;
    return a.name.localeCompare(b.name);
  });
}

function getAncestorDirPaths(filePath: string): string[] {
  const parts = filePath.split("/").filter(Boolean);
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    dirs.push(`${parts.slice(0, i).join("/")}/`);
  }
  return dirs;
}

function renderHighlighted(name: string, query: string) {
  const segs = highlightSegments(name, query);
  if (segs.length === 1 && !segs[0]?.match) return name;
  return segs.map((seg, idx) =>
    seg.match ? (
      <mark key={idx} className="fl-mark">
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

const TreeRow = memo(function TreeRow({
  row,
  isOpen,
  isActive,
  isFocused,
  isChanged,
  hasChangedInside,
  query,
  onActivate,
  onFocusPath,
  onPrefetchFile,
  onMentionInChat,
}: {
  row: FlatTreeRow;
  isOpen: boolean;
  isActive: boolean;
  isFocused: boolean;
  isChanged: boolean;
  hasChangedInside: boolean;
  query: string;
  onActivate: (node: TreeNode) => void;
  onFocusPath: (path: string) => void;
  onPrefetchFile?: (path: string) => void;
  onMentionInChat?: (mention: string) => void;
}) {
  const { node, depth } = row;
  return (
    <div
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={node.isDirectory ? isOpen : undefined}
      aria-selected={isActive || isFocused}
      tabIndex={isFocused ? 0 : -1}
      data-key={node.path}
      data-dir={node.isDirectory ? "true" : undefined}
      data-active={isActive ? "true" : undefined}
      style={{ "--depth": depth } as CSSProperties}
      className="fl-row rail-row-host"
      onClick={() => onActivate(node)}
      onFocus={() => {
        onFocusPath(node.path);
        if (!node.isDirectory) onPrefetchFile?.(node.path);
      }}
      onMouseEnter={() => {
        if (!node.isDirectory) onPrefetchFile?.(node.path);
      }}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onActivate(node);
        }
      }}
    >
      <span className="fl-caret" aria-hidden="true">
        {node.isDirectory ? (
          <ChevronRight
            size={11}
            strokeWidth={2}
            className={isOpen ? "is-open" : undefined}
          />
        ) : null}
      </span>
      {node.isDirectory ? (
        isOpen ? (
          <FolderOpen size={14} strokeWidth={1.6} className="fl-icon" />
        ) : (
          <Folder size={14} strokeWidth={1.6} className="fl-icon" />
        )
      ) : (
        <FileTypeIcon
          path={node.path}
          className="fl-icon h-3.5 w-3.5 shrink-0"
        />
      )}
      <span className="fl-name truncate">
        {renderHighlighted(node.name, query)}
      </span>
      <span className="rail-row-deco fl-deco">
        {isChanged || hasChangedInside ? (
          <span
            className="fl-dot"
            aria-label={isChanged ? "Changed" : "Contains changes"}
          />
        ) : null}
      </span>
      {onMentionInChat && (
        <span className="rail-row-acts">
          <button
            type="button"
            className="rail-btn"
            tabIndex={isFocused ? 0 : -1}
            aria-label={`Mention ${node.path} in chat`}
            title="Mention in chat"
            onClick={(e) => {
              e.stopPropagation();
              const clean = node.path.replace(/\/+$/, "");
              onMentionInChat(`@${clean}${node.isDirectory ? "/" : ""}`);
            }}
          >
            <AtSign size={13} strokeWidth={1.7} aria-hidden="true" />
          </button>
        </span>
      )}
    </div>
  );
});

export function WorkspaceFileTree({
  files,
  filesLoading = false,
  filesError = null,
  workspaceCapacityUnavailable = false,
  onReturnToCapacityChat,
  hasSandbox = true,
  diffFiles = [],
  activeFilePath,
  onOpenFile,
  onPrefetchFile,
  onRefresh,
  onMentionInChat,
  className,
}: {
  files: FileSuggestion[] | null | undefined;
  filesLoading?: boolean;
  filesError?: string | null;
  workspaceCapacityUnavailable?: boolean;
  onReturnToCapacityChat?: () => void;
  hasSandbox?: boolean;
  diffFiles?: DiffFile[];
  activeFilePath?: string | null;
  onOpenFile: (filePath: string) => void;
  onPrefetchFile?: (filePath: string) => void;
  onRefresh?: () => void;
  onMentionInChat?: (mention: string) => void;
  className?: string;
}) {
  const [filter, setFilter] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(250);
  const [refreshing, setRefreshing] = useState(false);
  const refreshInFlight = useRef(false);
  const pendingFocusPath = useRef<string | null>(null);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set(),
  );
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    pendingFocusPath.current = null;
    setVisibleLimit(250);
  }, [filter]);

  const handleRefresh = async () => {
    if (!onRefresh || !hasSandbox || filesLoading || refreshInFlight.current)
      return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      await onRefresh();
    } catch {
      // The file-list hook exposes the failure; do not replace prior files
      // with an empty list or treat a failed refresh as success.
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  };

  const changes = useMemo(() => {
    const fileSet = new Set<string>();
    const folderSet = new Set<string>();
    for (const df of diffFiles) {
      fileSet.add(df.path);
      for (const dir of getAncestorDirPaths(df.path)) {
        folderSet.add(dir);
      }
    }
    return { fileSet, folderSet };
  }, [diffFiles]);

  const treeRoot = useMemo(() => {
    if (!files || files.length === 0) return null;
    return buildFileTree(files);
  }, [files]);

  // Auto-expand active file's ancestor folders
  useEffect(() => {
    if (!activeFilePath) return;
    const ancestors = getAncestorDirPaths(activeFilePath);
    if (ancestors.length === 0) return;
    setExpandedPaths((prev) => {
      let changed = false;
      for (const dir of ancestors) {
        if (!prev.has(dir)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set(prev);
      for (const dir of ancestors) {
        next.add(dir);
      }
      return next;
    });
  }, [activeFilePath]);

  const q = filter.trim().toLowerCase();

  // Compute matching nodes & ancestor folders to auto-open while filtering
  const matches = useMemo(() => {
    if (!q || !treeRoot) return null;
    const keep = new Set<string>();
    const through = new Set<string>();

    const visit = (node: TreeNode): boolean => {
      let any = false;
      for (const child of node.children.values()) {
        const self = child.name.toLowerCase().includes(q);
        const below = child.isDirectory ? visit(child) : false;
        if (self || below) {
          keep.add(child.path);
          if (below) through.add(child.path);
          any = true;
        }
      }
      return any;
    };

    visit(treeRoot);
    return { keep, through };
  }, [q, treeRoot]);

  const isFolderOpen = useCallback(
    (dirPath: string) =>
      expandedPaths.has(dirPath) || Boolean(matches?.through.has(dirPath)),
    [expandedPaths, matches],
  );

  const rows = useMemo<FlatTreeRow[]>(() => {
    if (!treeRoot) return [];
    const out: FlatTreeRow[] = [];

    const walk = (node: TreeNode, depth: number, parentPath: string | null) => {
      for (const child of sortChildren(node)) {
        if (matches && !matches.keep.has(child.path)) continue;
        out.push({ node: child, depth, parentPath });
        if (child.isDirectory && isFolderOpen(child.path)) {
          walk(child, depth + 1, child.path);
        }
      }
    };

    walk(treeRoot, 0, null);
    return out;
  }, [treeRoot, matches, isFolderOpen]);

  const toggleFolder = useCallback((dirPath: string, open?: boolean) => {
    setExpandedPaths((prev) => {
      const wasOpen = prev.has(dirPath);
      const want = open ?? !wasOpen;
      if (want === wasOpen) return prev;
      const next = new Set(prev);
      if (want) next.add(dirPath);
      else next.delete(dirPath);
      return next;
    });
  }, []);

  const activateNode = useCallback(
    (node: TreeNode) => {
      setFocusPath(node.path);
      if (node.isDirectory) {
        toggleFolder(node.path);
      } else {
        onOpenFile(node.path);
      }
    },
    [onOpenFile, toggleFolder],
  );

  const focusIndex = useMemo(() => {
    if (rows.length === 0) return -1;
    const target = focusPath ?? activeFilePath ?? null;
    if (!target) return 0;
    const idx = rows.findIndex((r) => r.node.path === target);
    return idx >= 0 && idx < visibleLimit ? idx : 0;
  }, [rows, focusPath, activeFilePath, visibleLimit]);

  const focusRenderedRow = useCallback((path: string) => {
    const target = treeRef.current?.querySelector<HTMLElement>(
      `[data-key="${CSS.escape(path)}"]`,
    );
    if (!target) return false;
    target.focus();
    return true;
  }, []);

  useLayoutEffect(() => {
    const path = pendingFocusPath.current;
    if (!path) return;
    if (focusRenderedRow(path) || !rows.some((row) => row.node.path === path)) {
      pendingFocusPath.current = null;
    }
  }, [rows, visibleLimit, focusPath, focusRenderedRow]);

  const focusRowAt = useCallback(
    (idx: number) => {
      const targetIndex = Math.max(0, Math.min(rows.length - 1, idx));
      const row = rows[targetIndex];
      if (!row) return;
      setFocusPath(row.node.path);
      if (!focusRenderedRow(row.node.path)) {
        pendingFocusPath.current = row.node.path;
        if (targetIndex >= visibleLimit) {
          setVisibleLimit((prev) =>
            Math.min(
              rows.length,
              Math.max(prev, Math.ceil((targetIndex + 1) / 250) * 250),
            ),
          );
        }
      }
    },
    [rows, visibleLimit, focusRenderedRow],
  );

  const onTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      e.defaultPrevented ||
      !(e.target instanceof HTMLElement) ||
      e.target.getAttribute("role") !== "treeitem"
    )
      return;
    if (focusIndex < 0) return;
    const row = rows[focusIndex];
    if (!row) return;
    const open = row.node.isDirectory && isFolderOpen(row.node.path);

    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        focusRowAt(focusIndex + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        if (focusIndex === 0) {
          filterRef.current?.focus();
        } else {
          focusRowAt(focusIndex - 1);
        }
        break;
      case "Home":
        e.preventDefault();
        focusRowAt(0);
        break;
      case "End":
        e.preventDefault();
        // End targets the visible page, avoiding an eager 5,000-row render.
        // ArrowDown at the boundary mounts the next page and then focuses it.
        focusRowAt(Math.min(rows.length, visibleLimit) - 1);
        break;
      case "ArrowRight":
        e.preventDefault();
        if (row.node.isDirectory && !open) {
          toggleFolder(row.node.path, true);
        } else if (row.node.isDirectory) {
          focusRowAt(focusIndex + 1);
        }
        break;
      case "ArrowLeft":
        e.preventDefault();
        if (row.node.isDirectory && open) {
          toggleFolder(row.node.path, false);
        } else if (row.parentPath) {
          const parentIdx = rows.findIndex(
            (r) => r.node.path === row.parentPath,
          );
          if (parentIdx >= 0) focusRowAt(parentIdx);
        }
        break;
      default:
        break;
    }
  };

  return (
    <div className={cn("rail-col", className)}>
      {/* 1:1 Sable inline filter bar */}
      <div className="rail-bar rail-bar-field">
        <label className="fl-filter">
          <Search size={13.5} strokeWidth={1.6} aria-hidden="true" />
          <input
            ref={filterRef}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter files"
            aria-label="Filter workspace files"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && rows.length > 0) {
                e.preventDefault();
                focusRowAt(0);
              } else if (e.key === "Escape" && filter) {
                e.preventDefault();
                e.stopPropagation();
                setFilter("");
              }
            }}
          />
          {filter ? (
            <button
              type="button"
              className="fl-clear"
              aria-label="Clear filter"
              onClick={() => {
                setFilter("");
                filterRef.current?.focus();
              }}
            >
              <X size={10.5} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}
        </label>

        {expandedPaths.size > 0 || (onRefresh && hasSandbox) ? (
          <span className="rail-bar-actions">
            {expandedPaths.size > 0 && (
              <button
                type="button"
                className="rail-btn"
                onClick={() => setExpandedPaths(new Set())}
                aria-label="Collapse folders"
                title="Collapse folders"
              >
                <ChevronsDownUp
                  size={13.5}
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
              </button>
            )}
            {onRefresh && hasSandbox && (
              <button
                type="button"
                className="rail-btn"
                onClick={() => void handleRefresh()}
                disabled={filesLoading || refreshing}
                aria-busy={refreshing}
                aria-label="Refresh files"
                title="Refresh files"
              >
                <RefreshCw
                  size={13.5}
                  strokeWidth={1.6}
                  aria-hidden="true"
                  className={refreshing ? "animate-spin" : undefined}
                />
              </button>
            )}
          </span>
        ) : null}
      </div>

      {/* Tree rows */}
      <div className="rail-scroll">
        {filesError && files && hasSandbox && (
          <p role="alert" className="px-3 py-2 text-xs text-muted-foreground">
            Could not refresh files. Showing last loaded files.
          </p>
        )}
        {!hasSandbox ? (
          workspaceCapacityUnavailable ? (
            <div className="rail-empty">
              <p className="rail-empty-title" role="status">
                {WORKSPACE_CAPACITY_TITLE}
              </p>
              {onReturnToCapacityChat && (
                <>
                  <p>{WORKSPACE_CAPACITY_FOLLOW_UP}</p>
                  <button
                    type="button"
                    className="sable-btn-sm"
                    onClick={onReturnToCapacityChat}
                  >
                    Back to chat
                  </button>
                </>
              )}
            </div>
          ) : (
            <p className="rail-empty">Workspace not active yet.</p>
          )
        ) : filesLoading && files == null ? (
          <div role="status" className="rail-loading">
            <Loader2
              size={14}
              strokeWidth={1.6}
              className="animate-spin"
              aria-hidden="true"
            />
            <span>Reading the folder</span>
          </div>
        ) : files == null ? (
          <p role="alert" className="rail-empty">
            Could not load files.
          </p>
        ) : rows.length === 0 ? (
          filesError ? null : (
            <p className="rail-empty">
              {q
                ? "Nothing matches this filter."
                : "No repository files listed."}
            </p>
          )
        ) : (
          <div
            ref={treeRef}
            className="fl-tree"
            role="tree"
            aria-label="Workspace files"
            onKeyDown={onTreeKeyDown}
          >
            {rows.slice(0, visibleLimit).map((row, idx) => (
              <TreeRow
                key={row.node.path}
                row={row}
                isOpen={row.node.isDirectory && isFolderOpen(row.node.path)}
                isActive={
                  !row.node.isDirectory && activeFilePath === row.node.path
                }
                isFocused={idx === focusIndex}
                isChanged={
                  !row.node.isDirectory && changes.fileSet.has(row.node.path)
                }
                hasChangedInside={
                  row.node.isDirectory && changes.folderSet.has(row.node.path)
                }
                query={q}
                onActivate={activateNode}
                onFocusPath={setFocusPath}
                onPrefetchFile={onPrefetchFile}
                onMentionInChat={onMentionInChat}
              />
            ))}
            {rows.length > visibleLimit && (
              <div className="px-2 py-2">
                <button
                  type="button"
                  className="sable-btn-sm w-full justify-center"
                  onClick={() => setVisibleLimit((prev) => prev + 250)}
                >
                  Show more ({(rows.length - visibleLimit).toLocaleString()}{" "}
                  remaining)
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
