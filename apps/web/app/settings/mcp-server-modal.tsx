"use client";

import {
  FileJson,
  Globe,
  KeyRound,
  Loader2,
  Radio,
  Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type {
  CreateMcpServerInput,
  McpServerSummary,
  McpTransportType,
  UpdateMcpServerInput,
} from "@/hooks/use-mcp-servers";
import type {
  CreateUserSecretInput,
  UserSecretSummary,
} from "@/hooks/use-user-secrets";
import { type McpQuickPreset, parseMcpJsonImport } from "./mcp-presets";

type ModalMode = "custom" | "json" | "preset";

export interface McpServerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialMode: ModalMode;
  editingServer: McpServerSummary | null;
  selectedPreset: McpQuickPreset | null;
  secrets: UserSecretSummary[];
  onCreateServer: (input: CreateMcpServerInput) => Promise<McpServerSummary>;
  onUpdateServer: (
    id: string,
    input: UpdateMcpServerInput,
  ) => Promise<McpServerSummary>;
  onCreateSecret: (input: CreateUserSecretInput) => Promise<UserSecretSummary>;
}

function parseKeyValueLines(
  raw: string,
  separator: ":" | "=",
): Record<string, string> | undefined {
  const map: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key && val) map[key] = val;
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

function parseArgsLine(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const matches = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) return undefined;
  const cleaned = matches
    .map((token) =>
      (token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'"))
        ? token.slice(1, -1)
        : token,
    )
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function McpServerModal({
  open,
  onOpenChange,
  initialMode,
  editingServer,
  selectedPreset,
  secrets,
  onCreateServer,
  onUpdateServer,
  onCreateSecret,
}: McpServerModalProps) {
  const [mode, setMode] = useState<ModalMode>(initialMode);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransportType>("http");
  const [url, setUrl] = useState("");
  const [headersRaw, setHeadersRaw] = useState("");
  const [command, setCommand] = useState("");
  const [argsRaw, setArgsRaw] = useState("");
  const [envRaw, setEnvRaw] = useState("");
  const [jsonText, setJsonText] = useState("");

  // Preset secret binding state
  const [chosenSecretName, setChosenSecretName] = useState("");
  const [newSecretValue, setNewSecretValue] = useState("");

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNewSecretValue("");

    if (editingServer) {
      setMode("custom");
      setName(editingServer.name);
      setTransport(editingServer.transport);
      setUrl(editingServer.url ?? "");
      setHeadersRaw("");
      setCommand(editingServer.command ?? "");
      setArgsRaw(editingServer.args?.join(" ") ?? "");
      setEnvRaw("");
      return;
    }

    if (selectedPreset && initialMode === "preset") {
      setMode("preset");
      const defaultKey = selectedPreset.secret?.secretName ?? "";
      const existingMatch = secrets.find((s) => s.name === defaultKey);
      setChosenSecretName(existingMatch ? existingMatch.name : "__new__");
      return;
    }

    setMode(initialMode === "json" ? "json" : "custom");
    setName("");
    setTransport("http");
    setUrl("");
    setHeadersRaw("");
    setCommand("");
    setArgsRaw("");
    setEnvRaw("");
    setJsonText("");
  }, [open, editingServer, selectedPreset, initialMode, secrets]);

  const handlePresetInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPreset) return;
    setError(null);
    setSubmitting(true);

    try {
      let config: CreateMcpServerInput = { ...selectedPreset.config };

      if (selectedPreset.secret) {
        const spec = selectedPreset.secret;
        let boundSecretName = chosenSecretName;

        if (chosenSecretName === "__new__") {
          const trimmedVal = newSecretValue.trim();
          if (!trimmedVal) {
            setError(`Paste your ${spec.secretName} or choose a saved key`);
            setSubmitting(false);
            return;
          }
          await onCreateSecret({
            name: spec.secretName,
            value: trimmedVal,
            allowedHosts: spec.hostHint ? [spec.hostHint] : [],
            injectInSandbox: !spec.hostHint,
          });
          boundSecretName = spec.secretName;
        }

        const tokenRef = `${spec.valuePrefix ?? ""}{{SECRET:${boundSecretName}}}`;
        if (spec.target === "header" && config.transport !== "stdio") {
          config = {
            ...config,
            headers: {
              ...config.headers,
              [spec.fieldName]: tokenRef,
            },
          };
        } else if (spec.target === "env" && config.transport === "stdio") {
          config = {
            ...config,
            env: {
              ...config.env,
              [spec.fieldName]: tokenRef,
            },
          };
        }
      }

      await onCreateServer(config);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add MCP server");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCustomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Server name is required");
      return;
    }
    if (transport === "stdio" && !command.trim()) {
      setError("Command is required (e.g. npx)");
      return;
    }
    if (transport !== "stdio" && !url.trim()) {
      setError("Server URL is required");
      return;
    }

    setSubmitting(true);
    try {
      const headers = parseKeyValueLines(headersRaw, ":");
      const args = parseArgsLine(argsRaw);
      const env = parseKeyValueLines(envRaw, "=");

      if (editingServer) {
        await onUpdateServer(editingServer.id, {
          name: trimmedName,
          transport,
          ...(transport === "stdio"
            ? {
                command: command.trim(),
                args: args ?? [],
                ...(env ? { env } : {}),
              }
            : {
                url: url.trim(),
                ...(headers ? { headers } : {}),
              }),
        });
      } else if (transport === "stdio") {
        await onCreateServer({
          name: trimmedName,
          transport: "stdio",
          command: command.trim(),
          ...(args ? { args } : {}),
          ...(env ? { env } : {}),
        });
      } else {
        await onCreateServer({
          name: trimmedName,
          transport,
          url: url.trim(),
          ...(headers ? { headers } : {}),
        });
      }
      onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save MCP server",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleJsonImport = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = parseMcpJsonImport(jsonText);
    if (parsed.servers.length === 0) {
      setError(parsed.errors[0] ?? "No valid MCP servers found");
      return;
    }
    setSubmitting(true);
    try {
      for (const srv of parsed.servers) {
        await onCreateServer(srv);
      }
      onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not import MCP servers",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const insertSecretRef = (secretName: string) => {
    const ref = `{{SECRET:${secretName}}}`;
    if (transport === "stdio") {
      setEnvRaw((prev) =>
        prev.trim()
          ? `${prev.trim()}\n${secretName}=${ref}`
          : `${secretName}=${ref}`,
      );
    } else {
      setHeadersRaw((prev) =>
        prev.trim()
          ? `${prev.trim()}\nAuthorization: Bearer ${ref}`
          : `Authorization: Bearer ${ref}`,
      );
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">
            {editingServer
              ? `Edit ${editingServer.name}`
              : mode === "preset" && selectedPreset
                ? `Connect ${selectedPreset.label}`
                : "Add MCP server"}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {mode === "preset" && selectedPreset
              ? selectedPreset.description
              : "Attach a remote Streamable HTTP server, sandbox stdio command, or paste mcp.json."}
          </DialogDescription>
        </DialogHeader>

        {!editingServer && mode !== "preset" ? (
          <div className="inline-flex w-fit items-center rounded-lg border border-border/70 bg-muted/30 p-0.5">
            {(
              [
                { id: "custom", label: "Custom server" },
                { id: "json", label: "Paste mcp.json" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setMode(tab.id);
                  setError(null);
                }}
                className={`h-7 rounded-md px-2.5 text-xs font-medium transition-colors ${
                  mode === tab.id
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : null}

        {mode === "preset" && selectedPreset ? (
          <form onSubmit={handlePresetInstall} className="space-y-4">
            <div className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 font-mono text-[11px] text-muted-foreground">
              {selectedPreset.config.transport === "stdio"
                ? `${selectedPreset.config.command} ${(selectedPreset.config.args ?? []).join(" ")}`
                : selectedPreset.config.url}
            </div>

            {selectedPreset.secret ? (
              <div className="space-y-2.5">
                <label className="block text-xs font-medium text-foreground">
                  API key ({selectedPreset.secret.secretName})
                </label>
                {secrets.length > 0 ? (
                  <select
                    value={chosenSecretName}
                    onChange={(e) => setChosenSecretName(e.target.value)}
                    className="h-9 w-full rounded-lg border border-border/70 bg-background px-2.5 text-xs text-foreground"
                  >
                    <option value="__new__">
                      Save a new {selectedPreset.secret.secretName} to vault
                    </option>
                    {secrets.map((s) => (
                      <option key={s.id} value={s.name}>
                        Use saved key: {s.name} ({s.maskedHint})
                      </option>
                    ))}
                  </select>
                ) : null}

                {chosenSecretName === "__new__" ? (
                  <div className="space-y-1.5">
                    <input
                      type="password"
                      value={newSecretValue}
                      onChange={(e) => setNewSecretValue(e.target.value)}
                      placeholder={selectedPreset.secret.placeholder}
                      autoComplete="new-password"
                      className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      Saved encrypted in your API Keys vault and referenced as{" "}
                      <code className="font-mono text-foreground">
                        {`{{SECRET:${selectedPreset.secret.secretName}}}`}
                      </code>
                      .
                    </p>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                No API key required. Ready to connect immediately.
              </p>
            )}

            {error ? <p className="text-xs text-destructive">{error}</p> : null}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="h-8 rounded-lg border border-border/70 px-3 text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : null}
                <span>Add {selectedPreset.label}</span>
              </button>
            </div>
          </form>
        ) : mode === "json" ? (
          <form onSubmit={handleJsonImport} className="space-y-3">
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <FileJson className="size-3.5" strokeWidth={1.5} />
              <span>
                Paste a Cursor or Claude Code{" "}
                <code className="font-mono">mcp.json</code> snippet
              </span>
            </div>
            <textarea
              rows={8}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              placeholder={`{\n  "mcpServers": {\n    "context7": {\n      "url": "https://mcp.context7.com/mcp"\n    }\n  }\n}`}
              className="w-full rounded-lg border border-border/70 bg-background p-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
            />
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="h-8 rounded-lg border border-border/70 px-3 text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || !jsonText.trim()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : null}
                <span>Import servers</span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleCustomSubmit} className="space-y-3.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  Name
                </span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="my-mcp"
                  className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                />
              </label>

              <div className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  Transport
                </span>
                <div className="grid grid-cols-3 gap-1 rounded-lg border border-border/70 bg-muted/30 p-0.5">
                  {(
                    [
                      { id: "http", label: "HTTP", icon: Globe },
                      { id: "sse", label: "SSE", icon: Radio },
                      { id: "stdio", label: "Stdio", icon: Terminal },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setTransport(id)}
                      className={`inline-flex h-7 items-center justify-center gap-1 rounded-md text-[11px] font-medium transition-colors ${
                        transport === id
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <Icon className="size-3" strokeWidth={1.5} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {transport === "stdio" ? (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      Command
                    </span>
                    <input
                      type="text"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="npx"
                      className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      Arguments
                    </span>
                    <input
                      type="text"
                      value={argsRaw}
                      onChange={(e) => setArgsRaw(e.target.value)}
                      placeholder="-y @playwright/mcp@latest"
                      className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                    />
                  </label>
                </div>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Environment variables{" "}
                    <span className="font-normal text-muted-foreground">
                      (optional, KEY=VALUE per line)
                    </span>
                  </span>
                  <textarea
                    rows={3}
                    value={envRaw}
                    onChange={(e) => setEnvRaw(e.target.value)}
                    placeholder="API_TOKEN={{SECRET:MY_KEY}}"
                    className="w-full rounded-lg border border-border/70 bg-background p-2.5 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                  />
                </label>
              </>
            ) : (
              <>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Endpoint URL
                  </span>
                  <input
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://mcp.example.com/mcp"
                    className="h-9 w-full rounded-lg border border-border/70 bg-background px-3 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Headers{" "}
                    <span className="font-normal text-muted-foreground">
                      (optional, Name: Value per line)
                    </span>
                  </span>
                  <textarea
                    rows={3}
                    value={headersRaw}
                    onChange={(e) => setHeadersRaw(e.target.value)}
                    placeholder="Authorization: Bearer {{SECRET:MY_KEY}}"
                    className="w-full rounded-lg border border-border/70 bg-background p-2.5 font-mono text-xs text-foreground focus:border-foreground/40 focus:outline-none"
                  />
                </label>
              </>
            )}

            {secrets.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  <KeyRound className="size-3" strokeWidth={1.5} />
                  Insert secret:
                </span>
                {secrets.slice(0, 6).map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => insertSecretRef(s.name)}
                    className="rounded bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] text-blue-700 transition-colors hover:bg-blue-500/20 dark:bg-sky-400/12 dark:text-sky-300"
                  >
                    {s.name}
                  </button>
                ))}
              </div>
            ) : null}

            {error ? <p className="text-xs text-destructive">{error}</p> : null}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="h-8 rounded-lg border border-border/70 px-3 text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : null}
                <span>{editingServer ? "Save changes" : "Add server"}</span>
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
