"use client";

import {
  Check,
  ChevronDown,
  Cloud,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Loader2,
  MessageSquare,
  Plus,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CreateProjectDialog } from "@/components/create-project-dialog";
import { GitHubImportDialog } from "@/components/github-import-dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import type { Project } from "@/lib/db/schema";
import type { SidebarProjectGroup } from "@/lib/sessions/group-projects";

export type SelectedNewChatTarget =
  | { kind: "standalone" }
  | {
      kind: "session";
      sessionId: string;
      title: string;
      repoOwner?: string | null;
      repoName?: string | null;
    }
  | {
      kind: "folder";
      projectId: string;
      name: string;
    }
  | {
      kind: "github";
      projectId?: string;
      repoOwner: string;
      repoName: string;
      defaultBranch?: string | null;
    };

interface NewChatProjectPickerProps {
  readonly target: SelectedNewChatTarget;
  readonly projectGroups: SidebarProjectGroup[];
  readonly standaloneSessions: SessionWithUnread[];
  readonly onSelectTarget: (target: SelectedNewChatTarget) => void;
  readonly onCreateFolder: (
    name: string,
    options?: { assignSessionIds?: string[] },
  ) => Promise<Project>;
  readonly onCreateRepoProject: (input: {
    repoOwner: string;
    repoName: string;
    defaultBranch?: string | null;
  }) => Promise<Project>;
}

export function NewChatProjectPicker({
  target,
  projectGroups,
  standaloneSessions,
  onSelectTarget,
  onCreateFolder,
  onCreateRepoProject,
}: NewChatProjectPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projectGroups;
    return projectGroups.filter((group) => {
      const label =
        group.kind === "github"
          ? `${group.repoOwner}/${group.repoName}`
          : group.name;
      return label.toLowerCase().includes(q);
    });
  }, [projectGroups, query]);

  const triggerLabel =
    target.kind === "github"
      ? `${target.repoOwner}/${target.repoName}`
      : target.kind === "folder"
        ? target.name
        : target.kind === "session"
          ? target.repoOwner && target.repoName
            ? `${target.repoOwner}/${target.repoName} · ${target.title}`
            : target.title
          : "No project";

  const handleCreateProjectFromDialog = async (
    name: string,
    assignSessionIds: string[],
  ) => {
    const created = await onCreateFolder(name, { assignSessionIds });
    onSelectTarget({
      kind: "folder",
      projectId: created.id,
      name: created.name,
    });
  };

  const handleImportRepo = async (owner: string, repo: string) => {
    const created = await onCreateRepoProject({
      repoOwner: owner,
      repoName: repo,
    });
    onSelectTarget({
      kind: "github",
      projectId: created.id,
      repoOwner: created.repoOwner ?? owner,
      repoName: created.repoName ?? repo,
      defaultBranch: created.defaultBranch ?? null,
    });
    setOpen(false);
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setQuery("");
          }
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-sm font-medium text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground"
            aria-label={`Select project for new chat: ${triggerLabel}`}
            title={triggerLabel}
          >
            {target.kind === "folder" ? (
              <Folder className="size-4 shrink-0" strokeWidth={1.5} />
            ) : target.kind === "session" ? (
              <MessageSquare className="size-4 shrink-0" strokeWidth={1.5} />
            ) : (
              <Cloud className="size-4 shrink-0" strokeWidth={1.5} />
            )}
            <span className="truncate">{triggerLabel}</span>
            {target.kind === "session" ? (
              <span className="hidden shrink-0 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-block">
                shared VM
              </span>
            ) : null}
            <ChevronDown
              className="size-3.5 shrink-0 opacity-70"
              strokeWidth={1.5}
            />
          </button>
        </PopoverTrigger>

        <PopoverContent
          align="start"
          sideOffset={6}
          className="w-72 overflow-hidden rounded-xl border border-border/80 bg-popover p-1.5 shadow-lg"
        >
          {projectGroups.length > 3 && (
            <div className="mb-1.5 flex items-center gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5">
              <Search
                className="size-3.5 shrink-0 text-muted-foreground"
                strokeWidth={1.5}
              />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Filter projects"
                placeholder="Filter projects..."
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/70 outline-none"
              />
            </div>
          )}

          <div className="max-h-60 space-y-0.5 overflow-y-auto">
            <button
              type="button"
              onClick={() => {
                onSelectTarget({ kind: "standalone" });
                setOpen(false);
              }}
              className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-xs transition-colors ${
                target.kind === "standalone"
                  ? "bg-foreground/[0.07] font-medium text-foreground"
                  : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground"
              }`}
            >
              <MessageSquare
                className="size-3.5 shrink-0 opacity-80"
                strokeWidth={1.5}
              />
              <span className="min-w-0 flex-1 truncate">Standalone chat</span>
              {target.kind === "standalone" && (
                <Check className="size-3.5 shrink-0" strokeWidth={1.6} />
              )}
            </button>

            {filteredGroups.length > 0 && (
              <div className="my-1 border-t border-border/60 pt-1">
                {filteredGroups.map((group) => {
                  const label =
                    group.kind === "github"
                      ? `${group.repoOwner}/${group.repoName}`
                      : group.name;
                  const isSelected =
                    (group.kind === "github" &&
                      target.kind === "github" &&
                      group.repoOwner.toLowerCase() ===
                        target.repoOwner.toLowerCase() &&
                      group.repoName.toLowerCase() ===
                        target.repoName.toLowerCase()) ||
                    (group.kind === "folder" &&
                      target.kind === "folder" &&
                      group.projectId === target.projectId);

                  return (
                    <button
                      key={group.key}
                      type="button"
                      onClick={() => {
                        if (group.kind === "github") {
                          onSelectTarget({
                            kind: "github",
                            projectId: group.projectId,
                            repoOwner: group.repoOwner,
                            repoName: group.repoName,
                            defaultBranch: group.defaultBranch ?? null,
                          });
                        } else {
                          onSelectTarget({
                            kind: "folder",
                            projectId: group.projectId,
                            name: group.name,
                          });
                        }
                        setOpen(false);
                      }}
                      className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-xs transition-colors ${
                        isSelected
                          ? "bg-foreground/[0.07] font-medium text-foreground"
                          : "text-foreground/80 hover:bg-foreground/[0.04] hover:text-foreground"
                      }`}
                    >
                      {group.kind === "github" ? (
                        <Cloud
                          className="size-3.5 shrink-0 text-muted-foreground"
                          strokeWidth={1.5}
                        />
                      ) : (
                        <Folder
                          className="size-3.5 shrink-0 text-muted-foreground"
                          strokeWidth={1.5}
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      {isSelected && (
                        <Check
                          className="size-3.5 shrink-0"
                          strokeWidth={1.6}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mt-1.5 space-y-0.5 border-t border-border/60 pt-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setImportOpen(true);
              }}
              className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <FolderGit2 className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>Import GitHub repository</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setCreateProjectOpen(true);
              }}
              className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <FolderPlus className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>New project folder</span>
            </button>
          </div>
        </PopoverContent>
      </Popover>

      <GitHubImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImportRepo={handleImportRepo}
      />

      <CreateProjectDialog
        open={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
        standaloneSessions={standaloneSessions}
        onCreateProject={handleCreateProjectFromDialog}
      />
    </>
  );
}

interface NewChatBranchPickerProps {
  readonly owner: string;
  readonly repo: string;
  readonly knownDefaultBranch?: string | null;
  readonly metadataPending?: boolean;
  readonly selectedBranch: string | null;
  readonly isNewBranch: boolean;
  readonly onChange: (next: {
    branch: string | null;
    isNewBranch: boolean;
  }) => void;
}

interface BoundedBranches {
  branches: string[];
  defaultBranch: string;
  incomplete?: boolean;
}

async function loadBoundedBranches(
  owner: string,
  repo: string,
  signal: AbortSignal,
  query?: string,
): Promise<BoundedBranches> {
  const params = new URLSearchParams({ owner, repo, limit: "50" });
  if (query) params.set("query", query);
  const result = await fetch(`/api/github/branches?${params}`, { signal });
  if (!result.ok) throw new Error("Branches unavailable");
  const data = (await result.json()) as BoundedBranches;
  if (
    !Array.isArray(data.branches) ||
    !data.branches.every((branch) => typeof branch === "string") ||
    typeof data.defaultBranch !== "string" ||
    !data.defaultBranch
  )
    throw new Error("Branches unavailable");
  return data;
}

export function NewChatBranchPicker(props: NewChatBranchPickerProps) {
  // Repository changes discard state and abort both independent requests.
  return (
    <RepositoryBranchPicker
      key={JSON.stringify([props.owner, props.repo])}
      {...props}
    />
  );
}

function RepositoryBranchPicker({
  owner,
  repo,
  knownDefaultBranch,
  metadataPending,
  selectedBranch,
  isNewBranch,
  onChange,
}: NewChatBranchPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [base, setBase] = useState<BoundedBranches | null>(null);
  const [baseError, setBaseError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [remote, setRemote] = useState<{
    query: string;
    data?: BoundedBranches;
    error?: true;
  } | null>(null);
  const [searchRetry, setSearchRetry] = useState(0);
  const shouldLoad = Boolean(
    owner && repo && (open || (!metadataPending && !knownDefaultBranch)),
  );
  const q = query.trim();

  useEffect(() => {
    if (!shouldLoad || base) return;
    const controller = new AbortController();
    setBaseError(false);
    void loadBoundedBranches(owner, repo, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setBase(data);
      },
      () => {
        if (!controller.signal.aborted) setBaseError(true);
      },
    );
    return () => controller.abort();
  }, [shouldLoad, base, owner, repo, retry]);

  const needsSearch = Boolean(
    open && q && (baseError || (base && base.incomplete !== false)),
  );
  useEffect(() => {
    if (!needsSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void loadBoundedBranches(owner, repo, controller.signal, q).then(
        (data) => {
          if (!controller.signal.aborted) setRemote({ query: q, data });
        },
        () => {
          if (!controller.signal.aborted) setRemote({ query: q, error: true });
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [needsSearch, owner, repo, q, searchRetry]);

  const matches = remote?.query === q ? remote : null;
  const defaultBranch = base?.defaultBranch ?? knownDefaultBranch ?? null;
  const displayLabel = isNewBranch
    ? "New branch"
    : (selectedBranch ?? defaultBranch ?? "Default branch");
  const filteredBranches = useMemo(() => {
    const loaded = [...new Set(base?.branches)];
    const local = q
      ? loaded.filter((branch) =>
          branch.toLowerCase().includes(q.toLowerCase()),
        )
      : loaded;
    return [
      ...new Set([
        ...local,
        ...(needsSearch ? (matches?.data?.branches ?? []) : []),
      ]),
    ];
  }, [base, q, needsSearch, matches]);
  const isLoading = shouldLoad && !base && !baseError;
  const searchLoading = needsSearch && !matches;
  const error = q && needsSearch ? matches?.error : baseError;
  const incomplete = base?.incomplete !== false;
  const retryLoad = () => {
    if (q && needsSearch) {
      setRemote(null);
      setSearchRetry((value) => value + 1);
    } else setRetry((value) => value + 1);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          setRemote(null);
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.05] hover:text-foreground"
          aria-label={`Select Git branch: ${displayLabel}`}
          title={displayLabel}
        >
          <GitBranch className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="max-w-44 truncate font-mono text-[12px]">
            {displayLabel}
          </span>
          <ChevronDown
            className="size-3 shrink-0 opacity-70"
            strokeWidth={1.5}
          />
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-64 overflow-hidden rounded-xl border border-border/80 bg-popover p-1.5 shadow-lg"
      >
        <div className="mb-1.5 flex items-center gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5">
          <Search
            className="size-3.5 shrink-0 text-muted-foreground"
            strokeWidth={1.5}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setRemote(null);
            }}
            aria-label="Search branches"
            placeholder="Search branches..."
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/70 outline-none"
          />
        </div>

        <div className="max-h-56 space-y-0.5 overflow-y-auto">
          <button
            type="button"
            onClick={() => {
              onChange({ branch: null, isNewBranch: true });
              setQuery("");
              setRemote(null);
              setOpen(false);
            }}
            className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-xs transition-colors ${
              isNewBranch
                ? "bg-foreground/[0.07] font-medium text-foreground"
                : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground"
            }`}
          >
            <Plus className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span className="min-w-0 flex-1 truncate">Create new branch</span>
            {isNewBranch && (
              <Check className="size-3.5 shrink-0" strokeWidth={1.6} />
            )}
          </button>

          {isLoading || searchLoading ? (
            <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>
                {searchLoading
                  ? "Searching branch prefixes..."
                  : "Loading branches..."}
              </span>
            </div>
          ) : error ? (
            <div
              className="flex items-center justify-between gap-2 px-2 py-2 text-xs text-muted-foreground"
              role="status"
            >
              <span>Branches unavailable</span>
              <button
                type="button"
                className="min-h-6 shrink-0 underline underline-offset-2"
                onClick={retryLoad}
              >
                Retry
              </button>
            </div>
          ) : null}
          {filteredBranches.length > 0 ? (
            <div className="my-1 border-t border-border/60 pt-1">
              {filteredBranches.map((branch) => {
                const active =
                  !isNewBranch && (selectedBranch ?? defaultBranch) === branch;
                return (
                  <button
                    key={branch}
                    type="button"
                    onClick={() => {
                      onChange({ branch, isNewBranch: false });
                      setQuery("");
                      setRemote(null);
                      setOpen(false);
                    }}
                    className={`flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left font-mono text-[11.5px] transition-colors ${
                      active
                        ? "bg-foreground/[0.07] font-medium text-foreground"
                        : "text-foreground/80 hover:bg-foreground/[0.04] hover:text-foreground"
                    }`}
                  >
                    <GitBranch
                      className="size-3 shrink-0 text-muted-foreground"
                      strokeWidth={1.5}
                    />
                    <span className="min-w-0 flex-1 truncate">{branch}</span>
                    {active && (
                      <Check className="size-3.5 shrink-0" strokeWidth={1.6} />
                    )}
                  </button>
                );
              })}
            </div>
          ) : !isLoading && !searchLoading && !error ? (
            <div className="px-2 py-2 text-xs text-muted-foreground">
              {q
                ? incomplete
                  ? "No loaded or prefix matches"
                  : "No matching branches"
                : "No branches found"}
            </div>
          ) : null}
          {incomplete && (base || needsSearch) && (
            <div
              className="px-2 py-1.5 text-[11px] text-muted-foreground"
              role="status"
            >
              {q
                ? "GitHub prefix matches; other substring matches may exist."
                : "Showing up to 50 branches. Search by prefix for more."}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
