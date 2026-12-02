import {
  createSecretRedactor,
  type McpServerConfig,
  resolveSecretRecordTemplates,
  resolveSecretTemplates,
  type RuntimeSecret,
} from "@entry-agents/agent";
import { resolveAndAssertPublic } from "./url-safety";

export interface ResolveMcpServersResult {
  resolvedServers: McpServerConfig[];
  failures: Array<{ id?: string; name: string; error: string }>;
}

const FORBIDDEN_MCP_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
]);

function hasControlChars(value: string): boolean {
  return value.includes("\r") || value.includes("\n") || value.includes("\0");
}

function validateMcpHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const validated: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || hasControlChars(key) || hasControlChars(rawValue)) {
      throw new Error("MCP header contains invalid control characters");
    }
    if (FORBIDDEN_MCP_HEADERS.has(key.toLowerCase())) {
      throw new Error(`MCP header "${key}" is not allowed`);
    }
    validated[key] = rawValue;
  }
  return validated;
}

export async function resolveSingleMcpServerConfig(
  server: McpServerConfig,
  secrets: readonly RuntimeSecret[],
  onSecretUsed?: (names: string[]) => void,
): Promise<McpServerConfig> {
  if (server.transport === "stdio") {
    const resolvedEnv = resolveSecretRecordTemplates(server.env, secrets, {
      onSecretUsed,
    });
    return {
      ...server,
      env: resolvedEnv,
    };
  }

  let usedSecret = false;
  const trackSecretUsed = (names: string[]) => {
    if (names.length > 0) {
      usedSecret = true;
    }
    onSecretUsed?.(names);
  };

  const initialHost = (() => {
    try {
      return new URL(server.url).hostname;
    } catch {
      return undefined;
    }
  })();

  const resolvedUrl = resolveSecretTemplates(server.url, secrets, {
    targetUrl: server.url,
    targetHost: initialHost,
    onSecretUsed: trackSecretUsed,
  });

  await resolveAndAssertPublic(resolvedUrl);

  const parsedUrl = new URL(resolvedUrl);
  const finalHost = parsedUrl.hostname;
  const resolvedHeaders = validateMcpHeaders(
    resolveSecretRecordTemplates(server.headers, secrets, {
      targetUrl: resolvedUrl,
      targetHost: finalHost,
      onSecretUsed: trackSecretUsed,
    }),
  );

  const hasHeaders =
    resolvedHeaders !== undefined && Object.keys(resolvedHeaders).length > 0;
  if ((hasHeaders || usedSecret) && parsedUrl.protocol !== "https:") {
    throw new Error(
      "MCP servers that use authentication headers or secrets must use https://",
    );
  }

  return {
    ...server,
    url: resolvedUrl,
    headers: resolvedHeaders,
  };
}

export async function prepareMcpServersForExecution(
  servers: Array<McpServerConfig & { id?: string }>,
  secrets: readonly RuntimeSecret[],
  onSecretUsed?: (names: string[]) => void,
): Promise<ResolveMcpServersResult> {
  const redactor = createSecretRedactor(secrets);
  const resolvedServers: McpServerConfig[] = [];
  const failures: Array<{ id?: string; name: string; error: string }> = [];

  for (const server of servers) {
    try {
      const resolved = await resolveSingleMcpServerConfig(
        server,
        secrets,
        onSecretUsed,
      );
      resolvedServers.push(resolved);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failures.push({
        id: server.id,
        name: server.name,
        error: redactor.hasSecrets() ? redactor.redact(msg) : msg,
      });
    }
  }

  return { resolvedServers, failures };
}
