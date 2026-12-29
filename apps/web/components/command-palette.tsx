"use client";

import { isImeComposing } from "@/lib/ime-keyboard";

import {
  Activity,
  Blocks,
  Cable,
  CircleDashed,
  KeyRound,
  Link2,
  Loader2,
  Monitor,
  Moon,
  Network,
  Plug,
  Plus,
  Settings,
  SlidersHorizontal,
  Sun,
  Terminal,
  User,
} from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { ThemePreference } from "@/app/providers";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { useSession } from "@/hooks/use-session";
import { requireSessionListIdentity } from "@/lib/sessions/list-cache";
import type { SessionWithUnread } from "@/hooks/use-sessions";
import { filterInteractiveHistory } from "@/lib/sessions/interactive-history";

const MAX_PALETTE_SESSIONS = 10;

interface PalettePluginCommand {
  name: string;
  description: string;
  pluginName?: string;
}

type PaletteAccountCommandsProps = {
  isInSession: boolean;
  runAction: (action: () => void) => void;
};

// Keep account-sensitive data lazy: the global palette is mounted even when
// closed, but this observer exists only while the user has it open.
function PaletteAccountCommands(props: PaletteAccountCommandsProps) {
  const { session, error } = useSession();
  const viewerId = error ? null : session?.user?.id;
  if (!viewerId) return null;
  // A verified identity transition unmounts every previous request and row.
  // An A→B→A transition starts a fresh instance rather than reusing A's old one.
  return (
    <VerifiedPaletteAccountCommands
      key={viewerId}
      viewerId={viewerId}
      {...props}
    />
  );
}

function VerifiedPaletteAccountCommands({
  viewerId,
  isInSession,
  runAction,
}: PaletteAccountCommandsProps & { viewerId: string }) {
  const router = useRouter();
  const [sessions, setSessions] = useState<SessionWithUnread[]>([]);
  const [pluginCommands, setPluginCommands] = useState<PalettePluginCommand[]>(
    [],
  );
  const [loadingSessions, setLoadingSessions] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, cache: "no-store" as const };
    void fetch("/api/sessions?status=active", options)
      .then(async (res) => {
        if (!res.ok) return;
        const data = requireSessionListIdentity(
          (await res.json()) as {
            userId?: string;
            sessions?: SessionWithUnread[];
          },
          viewerId,
        );
        if (!controller.signal.aborted && Array.isArray(data.sessions)) {
          setSessions(
            filterInteractiveHistory(data.sessions, "active").slice(
              0,
              MAX_PALETTE_SESSIONS,
            ),
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSessions(false);
      });
    return () => controller.abort();
  }, [viewerId]);

  useEffect(() => {
    if (!isInSession) return;
    const controller = new AbortController();
    const options = { signal: controller.signal, cache: "no-store" as const };
    void fetch("/api/plugins/commands", options)
      .then(async (res) => {
        if (!res.ok) return;
        const data = requireSessionListIdentity(
          (await res.json()) as {
            userId?: string;
            commands?: PalettePluginCommand[];
          },
          viewerId,
        );
        if (!controller.signal.aborted && Array.isArray(data.commands))
          setPluginCommands(data.commands);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [viewerId, isInSession]);

  return (
    <>
      {isInSession && pluginCommands.length > 0 && (
        <>
          <CommandSeparator />
          <CommandGroup heading="Plugin Slash Commands">
            {pluginCommands.map((cmd) => (
              <CommandItem
                key={cmd.name}
                value={`/${cmd.name} ${cmd.description} ${cmd.pluginName ?? ""}`}
                onSelect={() =>
                  runAction(() => {
                    window.dispatchEvent(
                      new CustomEvent("entry:insert-composer-prompt", {
                        detail: { text: `/${cmd.name} ` },
                      }),
                    );
                  })
                }
              >
                <Terminal />
                <span className="font-mono font-medium">/{cmd.name}</span>
                <span className="ml-2 truncate text-xs text-muted-foreground">
                  {cmd.description}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>
        </>
      )}

      {(sessions.length > 0 || loadingSessions) && (
        <>
          <CommandSeparator />
          <CommandGroup heading="Recent Sessions">
            {loadingSessions && sessions.length === 0 ? (
              <CommandItem disabled>
                <Loader2 className="animate-spin" />
                <span>Loading sessions...</span>
              </CommandItem>
            ) : (
              sessions.map((session) => {
                const targetHref = session.latestChatId
                  ? `/chats/${session.latestChatId}`
                  : `/chats/${session.id}`;
                const repoLabel =
                  session.repoOwner && session.repoName
                    ? `${session.repoOwner}/${session.repoName}`
                    : null;
                return (
                  <CommandItem
                    key={session.id}
                    value={`${session.title} ${repoLabel ?? ""} ${session.branch ?? ""}`}
                    onSelect={() => runAction(() => router.push(targetHref))}
                  >
                    {session.hasStreaming ? (
                      <Loader2 className="animate-spin text-emerald-500" />
                    ) : (
                      <CircleDashed />
                    )}
                    <span className="truncate">{session.title}</span>
                    {repoLabel && (
                      <span className="ml-auto truncate font-mono text-[11px] text-muted-foreground max-w-[180px]">
                        {repoLabel}
                      </span>
                    )}
                  </CommandItem>
                );
              })
            )}
          </CommandGroup>
        </>
      )}
    </>
  );
}

export function CommandPalette({
  theme,
  setTheme,
}: {
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
}) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const pathname = usePathname();

  const isInSession =
    (pathname?.startsWith("/chats/") || pathname?.startsWith("/sessions/")) ??
    false;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setOpen((prev) => !prev);
      }
    };

    const handleOpenEvent = () => {
      setOpen(true);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("entry:open-command-palette", handleOpenEvent);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("entry:open-command-palette", handleOpenEvent);
    };
  }, []);

  const runAction = useCallback((action: () => void) => {
    setOpen(false);
    action();
  }, []);

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      title="Command Palette"
      description="Jump to sessions, plugins, settings, or workspace controls"
    >
      <CommandInput placeholder="Search sessions, settings, or /commands..." />
      <CommandList>
        <CommandEmpty>No matching commands or sessions found.</CommandEmpty>

        <CommandGroup heading="Workspace">
          <CommandItem onSelect={() => runAction(() => router.push("/chats"))}>
            <Plus />
            <span>New chat</span>
          </CommandItem>
          {isInSession && (
            <CommandItem
              onSelect={() =>
                runAction(() => {
                  window.dispatchEvent(
                    new CustomEvent("entry:toggle-agent-hub"),
                  );
                })
              }
            >
              <Network />
              <span>Toggle Agent Team Hub</span>
              <CommandShortcut>Alt+A</CommandShortcut>
            </CommandItem>
          )}
        </CommandGroup>

        {open && (
          <PaletteAccountCommands
            isInSession={isInSession}
            runAction={runAction}
          />
        )}

        <CommandSeparator />

        <CommandGroup heading="Settings & Extensions">
          <CommandItem
            onSelect={() => runAction(() => router.push("/settings/plugins"))}
          >
            <Blocks />
            <span>Plugins &amp; Runtime Hooks</span>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              runAction(() => router.push("/settings/mcp-servers"))
            }
          >
            <Plug />
            <span>MCP Servers</span>
          </CommandItem>
          <CommandItem
            onSelect={() => runAction(() => router.push("/settings/secrets"))}
          >
            <KeyRound />
            <span>API Keys &amp; Secrets</span>
          </CommandItem>
          <CommandItem
            onSelect={() => runAction(() => router.push("/settings/models"))}
          >
            <SlidersHorizontal />
            <span>Models</span>
          </CommandItem>
          <CommandItem
            onSelect={() => runAction(() => router.push("/settings/usage"))}
          >
            <Activity />
            <span>Usage &amp; Balance</span>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              runAction(() => router.push("/settings/preferences"))
            }
          >
            <Settings />
            <span>Preferences</span>
          </CommandItem>
          <CommandItem
            onSelect={() => runAction(() => router.push("/settings/accounts"))}
          >
            <Link2 />
            <span>Accounts</span>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              runAction(() => router.push("/settings/connections"))
            }
          >
            <Cable />
            <span>Integrations</span>
          </CommandItem>
          <CommandItem
            onSelect={() => runAction(() => router.push("/settings/profile"))}
          >
            <User />
            <span>Profile</span>
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading="Appearance">
          <CommandItem onSelect={() => runAction(() => setTheme("light"))}>
            <Sun />
            <span>Theme: Light</span>
            {theme === "light" && <CommandShortcut>Active</CommandShortcut>}
          </CommandItem>
          <CommandItem onSelect={() => runAction(() => setTheme("dark"))}>
            <Moon />
            <span>Theme: Dark</span>
            {theme === "dark" && <CommandShortcut>Active</CommandShortcut>}
          </CommandItem>
          <CommandItem onSelect={() => runAction(() => setTheme("system"))}>
            <Monitor />
            <span>Theme: System</span>
            {theme === "system" && <CommandShortcut>Active</CommandShortcut>}
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
