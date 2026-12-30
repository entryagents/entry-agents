"use client";

import { usePathname } from "next/navigation";
import { type ComponentType, useEffect, useState } from "react";

// Pages where GitHub access actually matters: session/chat pages (repo
// selection and repo-backed actions live there). The Accounts page owns its
// own connection status check. Everywhere else -- Models, Profile, Preferences,
// Usage, the marketing/landing pages, etc. -- has nothing to
// do with git and must stay usable even if the GitHub connection is
// broken. Not all users use GitHub for their sessions at all, so this
// gate should never be the thing standing between someone and an
// unrelated setting.
function pathNeedsGitHub(pathname: string): boolean {
  return (
    pathname === "/chats" ||
    pathname.startsWith("/chats/") ||
    pathname === "/sessions" ||
    pathname.startsWith("/sessions/")
  );
}

export function GitHubReconnectGate() {
  const pathname = usePathname();
  // Keep the status/auth hooks out of unrelated route startup entirely,
  // not just the dialog. The status endpoint reconciles GitHub installations
  // and can perform provider requests and database writes.
  const needsGitHub = Boolean(pathname && pathNeedsGitHub(pathname));
  const [Prompt, setPrompt] = useState<ComponentType<{
    pathname: string;
  }> | null>(null);
  useEffect(() => {
    if (!needsGitHub || Prompt) return;
    let active = true;
    void import("./github-reconnect-prompt")
      .then(({ GitHubReconnectPrompt }) => {
        if (active) setPrompt(() => GitHubReconnectPrompt);
      })
      .catch(() => {
        // A failed optional reconnect UI download must never block the page.
        // A later route change attempts the import again.
      });
    return () => {
      active = false;
    };
  }, [needsGitHub, pathname, Prompt]);

  if (!pathname || !needsGitHub || !Prompt) return null;
  return <Prompt pathname={pathname} />;
}
