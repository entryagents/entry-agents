"use client";

import { FolderGit2, Settings } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { GitHubImportDialog } from "@/components/github-import-dialog";
import { SidebarTrigger } from "@/components/ui/sidebar";

export function GitHubHubEmpty() {
  const router = useRouter();
  const [importOpen, setImportOpen] = useState(false);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <header className="border-b border-border/70 px-4 py-3.5 sm:px-6">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-2">
          <SidebarTrigger className="md:hidden" />
          <h1 className="text-[15px] font-semibold tracking-tight text-foreground">
            GitHub
          </h1>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-4 py-12">
        <div className="w-full max-w-md rounded-xl border border-border/80 bg-card/30 px-6 py-10 text-center">
          <div className="mx-auto grid size-10 place-items-center rounded-lg border border-border/80 bg-muted/40 text-muted-foreground">
            <FolderGit2 className="size-5" strokeWidth={1.6} />
          </div>
          <h2 className="mt-4 text-base font-semibold tracking-tight text-foreground">
            Connect a repository
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            Track pull requests, CI checks, issues, commits, and branches for
            your connected repositories in one place.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background transition-opacity hover:opacity-90 cursor-pointer"
            >
              <FolderGit2 className="size-3.5" strokeWidth={1.6} />
              <span>Import repository</span>
            </button>
            <Link
              href="/settings/connections"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-background px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/60"
            >
              <Settings className="size-3.5" strokeWidth={1.6} />
              <span>GitHub settings</span>
            </Link>
          </div>
        </div>
      </main>

      <GitHubImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImportRepo={(owner, repo) => {
          setImportOpen(false);
          router.push(
            `/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
          );
        }}
      />
    </div>
  );
}
