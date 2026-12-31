import { tool } from "ai";
import { z } from "zod";
import { getSandbox, shellEscape } from "./utils";
import { fetchPinnedPublicRead } from "./public-web-read";
import {
  WEB_FETCH_BODY_DIR,
  buildWebFetchBodyFileName,
} from "./web-fetch-body";
import { getToolTimeoutMs } from "./tool-timeouts";
import {
  discardWebBody,
  isAllowedWebUrl,
  isPrivateHost,
  MAX_HOST_FETCH_BYTES,
  MAX_WEB_REDIRECTS,
  parseIpv4Address,
  parseIpv6Address,
  readBoundedWebBody,
  REDIRECT_STATUS_CODES,
  validatePublicWebUrl,
} from "./web-fetch-safety";
import {
  createSecretRedactor,
  isUrlAllowedForSecret,
  resolveSecretRecordTemplates,
  resolveSecretTemplates,
  type RuntimeSecret,
  type SecretRedactor,
} from "../lib/secret-redactor";

import { isScaleDownConfigured, scaleDownCompress } from "../lib/scaledown";

export { isAllowedWebUrl, isPrivateHost } from "./web-fetch-safety";

const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_BODY_LENGTH = 10_000;
const FETCH_COMPRESS_THRESHOLD_CHARS = 6_000;

async function maybeCompressFetchedBody(
  body: string,
  url: string,
): Promise<{ body: string; compressed: boolean }> {
  if (
    body.length < FETCH_COMPRESS_THRESHOLD_CHARS ||
    !isScaleDownConfigured()
  ) {
    return { body, compressed: false };
  }
  const result = await scaleDownCompress({
    context: body,
    prompt: `Extract the key content, API data, documentation, and error details from this HTTP response (${url.slice(0, 180)}), preserving exact URLs, code snippets, and JSON fields.`,
  });
  if (!result) {
    return { body, compressed: false };
  }
  return { body: result.compressedText, compressed: true };
}

async function resolveAndValidateHostAddresses(params: {
  hostname: string;
  sandbox: Awaited<ReturnType<typeof getSandbox>>;
  workingDirectory: string;
  abortSignal?: AbortSignal;
}): Promise<{ isSafe: boolean; resolvedIps: string[] }> {
  if (isPrivateHost(params.hostname)) {
    return { isSafe: false, resolvedIps: [] };
  }

  if (parseIpv4Address(params.hostname) || parseIpv6Address(params.hostname)) {
    return { isSafe: true, resolvedIps: [params.hostname] };
  }

  const result = await params.sandbox.exec(
    `getent ahosts ${shellEscape(params.hostname)} | awk '{print $1}' | sort -u`,
    params.workingDirectory,
    5000,
    { signal: params.abortSignal },
  );

  if (!result.success) {
    return { isSafe: false, resolvedIps: [] };
  }

  const addresses = result.stdout
    .split("\n")
    .map((address) => address.trim())
    .filter(Boolean);

  if (addresses.length === 0 || addresses.some(isPrivateHost)) {
    return { isSafe: false, resolvedIps: [] };
  }

  return { isSafe: true, resolvedIps: addresses };
}

const fetchInputSchema = z.object({
  url: z
    .string()
    .url({ protocol: /^https?$/ })
    .refine(isAllowedWebUrl, "URL must use http(s) and a public host")
    .describe("The URL to fetch"),
  method: z
    .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
    .optional()
    .describe("HTTP method. Default: GET"),
  sandboxFree: z
    .boolean()
    .optional()
    .describe(
      "For public web research, set true to fetch directly without starting, connecting to, or writing files in a workspace. GET and HEAD only.",
    ),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe("Optional HTTP headers as key-value pairs"),
  body: z
    .string()
    .optional()
    .describe("Optional request body (for POST/PUT/PATCH)"),
});

const fetchOutputSchema = z.union([
  z.object({
    success: z.literal(true),
    status: z.number().int().nullable(),
    body: z.string(),
    truncated: z.boolean(),
    // When the body was truncated, the FULL response is persisted to
    // this sandbox path (upstream #781 / PR #813) so the agent can
    // grep/read it instead of losing it or blowing up the context.
    savedTo: z.string().optional(),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

const REDIRECT_MARKER_PREFIX = "__WEB_FETCH_REDIR__:";

function stripCrossOriginAuthHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "cookie" ||
      lower === "proxy-authorization"
    ) {
      continue;
    }
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

export const webFetchTool = tool({
  needsApproval: async (args, { experimental_context }) => {
    const ctx = experimental_context as
      | {
          permissionMode?: "ask" | "autoAccept" | "fullAccess";
          planMode?: boolean;
        }
      | undefined;
    const method = (args?.method ?? "GET").toUpperCase();
    // In Plan Mode, read-only GET/HEAD fetches do not interrupt planning;
    // mutating HTTP methods are refused in execute().
    if (ctx?.planMode && (method === "GET" || method === "HEAD")) {
      return false;
    }
    const mode = ctx?.permissionMode;
    // Unlike bash/read/write (which only gate genuinely dangerous
    // actions), every web_fetch needs approval in "ask" mode -- it's the
    // one truly blanket gate. "autoAccept" exists specifically to lift
    // this one, since it fires on every single outbound request and is
    // the noisiest gate by far; it still leaves dangerous bash and .env
    // access gated. "fullAccess" skips this too, obviously.
    return (mode ?? "ask") === "ask";
  },
  description: `Fetch a URL from the web.

USAGE:
- Make HTTP requests to external URLs
- Supports GET, POST, PUT, PATCH, DELETE, and HEAD methods
- Returns the response status and body text
- For public web research use sandboxFree: true with GET/HEAD. This never starts or accesses a workspace.
- Body is truncated to ${MAX_BODY_LENGTH} characters to protect the context window
- A workspace fetch may return savedTo for a larger body. Use grep or read only if that path was actually returned and the user needs workspace work. Sandbox-free responses never save a workspace file.

EXAMPLES:
- Simple GET: url: "https://api.example.com/data"
- POST with JSON: url: "https://api.example.com/items", method: "POST", headers: {"Content-Type": "application/json"}, body: "{\\\\"name\\\\":\\\\"item\\\\"}"`,
  inputSchema: fetchInputSchema,
  outputSchema: fetchOutputSchema,
  execute: async (
    { url, method = "GET", headers, body, sandboxFree = false },
    { experimental_context, abortSignal },
  ) => {
    const isPlanMode = Boolean(
      (experimental_context as { planMode?: boolean } | undefined)?.planMode,
    );
    const normalizedMethod = method.toUpperCase();
    if (
      isPlanMode &&
      normalizedMethod !== "GET" &&
      normalizedMethod !== "HEAD"
    ) {
      return {
        url,
        status: 403,
        statusText: "Forbidden in Plan Mode",
        headers: {},
        body: `Plan Mode is strictly read-only: HTTP ${normalizedMethod} requests are blocked. Only GET and HEAD are allowed while planning.`,
        truncated: false,
      };
    }
    if (
      sandboxFree &&
      normalizedMethod !== "GET" &&
      normalizedMethod !== "HEAD"
    ) {
      return {
        success: false,
        error: "Sandbox-free public web research only supports GET and HEAD.",
      };
    }
    const secretCtx = (
      experimental_context && typeof experimental_context === "object"
        ? experimental_context
        : {}
    ) as {
      secrets?: RuntimeSecret[];
      secretRedactor?: SecretRedactor;
      onSecretUsed?: (names: string[]) => void;
    };
    const redactor =
      secretCtx.secretRedactor ?? createSecretRedactor(secretCtx.secrets);
    const redact = (value: string) =>
      redactor.hasSecrets() ? redactor.redact(value) : value;

    const usedSecretNamesSet = new Set<string>();
    const trackSecretUsed = (names: string[]) => {
      for (const name of names) usedSecretNamesSet.add(name);
    };

    const initialParsedUrl = new URL(url);
    let resolvedUrl = url;
    let resolvedHeaders = headers;
    let resolvedBody = body;

    try {
      resolvedUrl = resolveSecretTemplates(url, secretCtx.secrets, {
        targetUrl: url,
        targetHost: initialParsedUrl.hostname,
        onSecretUsed: trackSecretUsed,
      });
      const resolvedParsedUrl = new URL(resolvedUrl);
      resolvedHeaders = resolveSecretRecordTemplates(
        headers,
        secretCtx.secrets,
        {
          targetUrl: resolvedUrl,
          targetHost: resolvedParsedUrl.hostname,
          onSecretUsed: trackSecretUsed,
        },
      );
      if (body !== undefined) {
        resolvedBody = resolveSecretTemplates(body, secretCtx.secrets, {
          targetUrl: resolvedUrl,
          targetHost: resolvedParsedUrl.hostname,
          onSecretUsed: trackSecretUsed,
        });
      }
    } catch (error) {
      return {
        success: false,
        error: redact(error instanceof Error ? error.message : String(error)),
      };
    }

    const usedSecretNames = [...usedSecretNamesSet];
    if (usedSecretNames.length > 0 && secretCtx.onSecretUsed) {
      try {
        secretCtx.onSecretUsed(usedSecretNames);
      } catch {
        // Non-fatal telemetry callback
      }
    }

    // Configurable per-tool timeout (upstream #798):
    // TOOL_TIMEOUT_WEB_FETCH_MS overrides the 30s default.
    const timeoutMs = getToolTimeoutMs("web_fetch", DEFAULT_TIMEOUT_MS);

    const bodyFileName = buildWebFetchBodyFileName(url);
    const bodyFilePath = `${WEB_FETCH_BODY_DIR}/${bodyFileName}`;

    // An explicit read-only public research call is independent of any
    // retained sandbox metadata. Do not call getSandbox (which may admit a
    // replacement), even as a convenience when a response is truncated.
    const hasSandbox =
      !sandboxFree &&
      Boolean(
        (experimental_context as { sandbox?: unknown } | undefined)?.sandbox,
      );

    const runServerSideFetch = async (): Promise<
      | {
          success: true;
          status: number;
          body: string;
          truncated: boolean;
          savedTo?: string;
        }
      | { success: false; status?: number; error: string }
    > => {
      const usedSecrets = (secretCtx.secrets ?? []).filter((s) =>
        usedSecretNamesSet.has(s.name),
      );
      let serverUrl = resolvedUrl;
      let serverMethod = method;
      let serverHeaders = resolvedHeaders;
      let serverBody = resolvedBody;

      for (
        let redirectCount = 0;
        redirectCount <= MAX_WEB_REDIRECTS;
        redirectCount++
      ) {
        const timeoutController = new AbortController();
        const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
        const combinedSignal = abortSignal
          ? AbortSignal.any([abortSignal, timeoutController.signal])
          : timeoutController.signal;

        try {
          const pinnedRead = sandboxFree
            ? await fetchPinnedPublicRead(serverUrl, {
                method: serverMethod,
                headers: serverHeaders,
                signal: combinedSignal,
              })
            : undefined;
          const parsedServerUrl =
            pinnedRead?.parsed ??
            (await validatePublicWebUrl(serverUrl, combinedSignal));
          const response =
            pinnedRead?.response ??
            (await fetch(serverUrl, {
              method: serverMethod,
              headers: serverHeaders,
              body:
                serverMethod !== "GET" &&
                serverMethod !== "HEAD" &&
                serverBody !== undefined
                  ? serverBody
                  : undefined,
              redirect: "manual",
              signal: combinedSignal,
            }));

          if (REDIRECT_STATUS_CODES.has(response.status)) {
            discardWebBody(response);
            const location = response.headers.get("location");
            if (!location) {
              return {
                success: false,
                error: "Fetch failed: Redirect missing Location header",
              };
            }
            if (redirectCount >= MAX_WEB_REDIRECTS) {
              return {
                success: false,
                error: "Fetch failed: Too many redirects",
              };
            }

            let nextUrl: string;
            try {
              nextUrl = new URL(location, serverUrl).toString();
            } catch {
              return {
                success: false,
                error: "Fetch failed: Invalid redirect URL",
              };
            }

            for (const usedSecret of usedSecrets) {
              if (
                usedSecret.allowedHosts &&
                usedSecret.allowedHosts.length > 0 &&
                !isUrlAllowedForSecret(nextUrl, usedSecret.allowedHosts)
              ) {
                return {
                  success: false,
                  error: redact(
                    `Secret "${usedSecret.name}" is restricted to (${usedSecret.allowedHosts.join(", ")}) and refused redirect to "${nextUrl}".`,
                  ),
                };
              }
            }

            const nextParsed = new URL(nextUrl);
            if (nextParsed.origin !== parsedServerUrl.origin) {
              serverHeaders = sandboxFree
                ? undefined
                : stripCrossOriginAuthHeaders(serverHeaders);
            }

            if (
              response.status === 303 ||
              ((response.status === 301 || response.status === 302) &&
                serverMethod !== "GET" &&
                serverMethod !== "HEAD")
            ) {
              serverMethod = "GET";
              serverBody = undefined;
            }

            serverUrl = nextUrl;
            continue;
          }

          const contentType = (
            response.headers.get("content-type") ?? ""
          ).toLowerCase();
          const mimeType = contentType.split(";")[0]?.trim() ?? "";
          const isBinaryContent =
            mimeType.startsWith("image/") ||
            mimeType.startsWith("audio/") ||
            mimeType.startsWith("video/") ||
            mimeType.startsWith("font/") ||
            mimeType === "application/zip" ||
            mimeType === "application/x-zip-compressed" ||
            mimeType === "application/pdf" ||
            mimeType === "application/octet-stream" ||
            mimeType === "application/gzip" ||
            mimeType === "application/x-gzip" ||
            mimeType === "application/x-tar" ||
            mimeType === "application/x-7z-compressed" ||
            mimeType.startsWith("application/vnd.");

          if (isBinaryContent) {
            discardWebBody(response);
            const contentLength = response.headers.get("content-length");
            const sizeNote = contentLength ? `, ${contentLength} bytes` : "";
            const isArchive =
              mimeType === "application/zip" ||
              mimeType === "application/x-zip-compressed" ||
              mimeType === "application/gzip" ||
              mimeType === "application/x-gzip";
            const hint = isArchive
              ? sandboxFree
                ? "Use archive_tool (action: inspect_url) only for an authorized public archive URL."
                : `Use archive_tool (action: "inspect_url", url: "${serverUrl}") to list and extract text files from this archive directly without needing a sandbox.`
              : hasSandbox
                ? "Use the bash tool to download and inspect binary files (e.g., curl -L -o file <url>)."
                : "This public-web fetch only reads text. Look for a textual or HTML alternative.";
            return {
              success: false,
              status: response.status,
              error: redact(
                `Fetch returned binary content (${mimeType}${sizeNote}), which web_fetch cannot decode as text. ${hint}`,
              ),
            };
          }

          const { rawText, hitByteCap } = await readBoundedWebBody(
            response,
            MAX_HOST_FETCH_BYTES,
            combinedSignal,
          );

          const safeText = redact(rawText);
          const truncated = hitByteCap || safeText.length > MAX_BODY_LENGTH;
          let savedPath: string | undefined;

          if (truncated && hasSandbox) {
            try {
              const sandbox = await getSandbox(
                experimental_context,
                "web_fetch",
              );
              if (sandbox.writeFile) {
                await sandbox.writeFile(bodyFilePath, safeText, "utf-8");
                savedPath = bodyFilePath;
              }
            } catch {
              // Non-fatal if sandbox isn't booted when persisting large body
            }
          }

          const boundedBody = truncated
            ? safeText.slice(0, MAX_BODY_LENGTH)
            : safeText;
          // Public research keeps the bounded source text as evidence; it
          // does not trigger another paid compression/model service.
          const compressedResult = sandboxFree
            ? { body: boundedBody, compressed: false }
            : await maybeCompressFetchedBody(boundedBody, serverUrl);

          return {
            success: true,
            status: response.status,
            body: compressedResult.body,
            truncated,
            ...(compressedResult.compressed ? { compressed: true } : {}),
            ...(savedPath ? { savedTo: savedPath } : {}),
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          return {
            success: false,
            error: redact(`Fetch failed: ${message}`),
          };
        } finally {
          clearTimeout(timer);
        }
      }

      return {
        success: false,
        error: "Fetch failed: Too many redirects",
      };
    };

    // Execute server-side via SSRF-guarded Node fetch whenever:
    // 1. Any secret template was resolved (so plaintext secrets never touch the sandbox), OR
    // 2. No workspace context is present, or the caller explicitly requested
    //    sandbox-free research (including when stale workspace metadata exists).
    if (usedSecretNames.length > 0 || !hasSandbox) {
      return runServerSideFetch();
    }

    const sandbox = await getSandbox(experimental_context, "web_fetch");
    const workingDirectory = sandbox.workingDirectory;

    // curl is not guaranteed on every sandbox base image (the boxd ubuntu
    // image ships neither curl nor wget), which used to make every
    // web_fetch call fail with "curl: command not found".
    //
    // The guard is a shell PREFIX on the fetch command itself rather than
    // extra sandbox.exec() round-trips. That matters: adding probe calls
    // would change the number and ordering of execs, and callers/tests
    // observe the exact command. Inlining keeps the fetch a single exec
    // while still self-healing when curl is missing (root-first apt-get,
    // sudo fallback -- the same pattern as the git guard in
    // packages/sandbox/boxd/connect.ts). When curl is already present
    // (the common case) the prefix is a cheap no-op.
    const ensureCurl = [
      "command -v curl >/dev/null 2>&1 || {",
      "  apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq curl >/dev/null 2>&1;",
      "  command -v curl >/dev/null 2>&1 ||",
      "    sudo -n apt-get update -qq >/dev/null 2>&1 && sudo -n apt-get install -y -qq curl >/dev/null 2>&1;",
      "};",
    ].join(" ");

    let currentUrl = resolvedUrl;
    let currentMethod = method;
    let currentHeaders = resolvedHeaders;
    let currentBody = resolvedBody;

    for (
      let redirectCount = 0;
      redirectCount <= MAX_WEB_REDIRECTS;
      redirectCount++
    ) {
      if (!isAllowedWebUrl(currentUrl)) {
        return {
          success: false,
          error: "Fetch failed: URL must use http(s) and a public host",
        };
      }

      const parsedUrl = new URL(currentUrl);
      const { isSafe, resolvedIps } = await resolveAndValidateHostAddresses({
        hostname: parsedUrl.hostname,
        sandbox,
        workingDirectory,
        abortSignal,
      });

      if (!isSafe || resolvedIps.length === 0) {
        return {
          success: false,
          error: "Fetch failed: URL resolves to a private or internal host",
        };
      }

      const port =
        parsedUrl.port || (parsedUrl.protocol === "https:" ? "443" : "80");
      // Follow redirects explicitly in TS (not via `curl -L`) so every hop
      // undergoes URL scheme validation, private-IP blocking, DNS resolution,
      // and `--resolve` IP pinning before any packet is sent.
      const args: string[] = [
        "curl",
        "-sS",
        "--proto",
        shellEscape("=http,https"),
      ];

      for (const ip of resolvedIps) {
        args.push(
          "--resolve",
          shellEscape(`${parsedUrl.hostname}:${port}:${ip}`),
        );
      }

      args.push(
        "-X",
        currentMethod,
        "--max-time",
        String(Math.ceil(timeoutMs / 1000)),
        "-o",
        shellEscape(bodyFilePath),
        "-w",
        shellEscape("%{http_code}\t%{redirect_url}"),
      );

      if (currentHeaders) {
        for (const [key, value] of Object.entries(currentHeaders)) {
          args.push("-H", shellEscape(`${key}: ${value}`));
        }
      }

      if (currentMethod !== "GET" && currentMethod !== "HEAD" && currentBody) {
        args.push("-d", shellEscape(currentBody));
      }

      args.push(shellEscape(currentUrl));

      const command = [
        ensureCurl,
        `mkdir -p ${shellEscape(WEB_FETCH_BODY_DIR)}`,
        `meta=$(${args.join(" ")})`,
        "curlExit=$?",
        'status=$(printf "%s" "$meta" | cut -f1)',
        'redir=$(printf "%s" "$meta" | cut -f2-)',
        `size=$(wc -c < ${shellEscape(bodyFilePath)} 2>/dev/null || printf 0)`,
        `head -c ${MAX_BODY_LENGTH} ${shellEscape(bodyFilePath)}`,
        `if [ -n "$redir" ]; then printf '\\n${REDIRECT_MARKER_PREFIX}%s' "$redir"; fi`,
        "printf '\\n%s' \"$status\"",
        "printf '\\n%s' \"$size\"",
        "exit $curlExit",
      ].join("\n");

      try {
        const result = await sandbox.exec(
          command,
          workingDirectory,
          timeoutMs + 5_000,
          {
            signal: abortSignal,
          },
        );

        if (result.exitCode !== 0 && result.exitCode !== 23) {
          const errText = `${result.stderr || ""} ${result.stdout || ""}`;
          const isSandboxNetworkFailure =
            result.exitCode === 6 ||
            result.exitCode === 7 ||
            result.exitCode === 28 ||
            result.exitCode === 35 ||
            result.exitCode === 56 ||
            /failed to connect|could not resolve|couldn't connect|timed out|operation timed out/i.test(
              errText,
            );
          if (isSandboxNetworkFailure) {
            return runServerSideFetch();
          }
          return {
            success: false,
            error: redact(
              `Fetch failed: ${result.stderr || result.stdout || "Unknown error"}`,
            ),
          };
        }

        const output = result.stdout ?? "";
        // Output shape: [preview body](\n__WEB_FETCH_REDIR__:url)?\n[status]\n[size]
        const lines = output.split("\n");
        const sizeText =
          lines.length >= 1 ? (lines[lines.length - 1] ?? "").trim() : "";
        const statusText =
          lines.length >= 2 ? (lines[lines.length - 2] ?? "").trim() : "";
        const maybeRedirLine =
          lines.length >= 3 ? (lines[lines.length - 3] ?? "") : "";
        const hasRedirMarker = maybeRedirLine.startsWith(
          REDIRECT_MARKER_PREFIX,
        );
        const redirectTarget = hasRedirMarker
          ? maybeRedirLine.slice(REDIRECT_MARKER_PREFIX.length).trim()
          : "";
        const bodyLinesEnd = hasRedirMarker ? -3 : -2;
        const responseBody =
          lines.length >= 2 ? lines.slice(0, bodyLinesEnd).join("\n") : output;
        const status = /^\d+$/.test(statusText)
          ? parseInt(statusText, 10)
          : null;

        if (
          status !== null &&
          REDIRECT_STATUS_CODES.has(status) &&
          redirectTarget.length > 0
        ) {
          if (redirectCount >= MAX_WEB_REDIRECTS) {
            return {
              success: false,
              error: "Fetch failed: Too many redirects",
            };
          }

          let nextUrl: string;
          try {
            nextUrl = new URL(redirectTarget, currentUrl).toString();
          } catch {
            return {
              success: false,
              error: "Fetch failed: Invalid redirect URL",
            };
          }

          const nextParsed = new URL(nextUrl);
          if (nextParsed.origin !== parsedUrl.origin) {
            currentHeaders = stripCrossOriginAuthHeaders(currentHeaders);
          }

          if (
            status === 303 ||
            ((status === 301 || status === 302) &&
              currentMethod !== "GET" &&
              currentMethod !== "HEAD")
          ) {
            currentMethod = "GET";
            currentBody = undefined;
          }

          currentUrl = nextUrl;
          continue;
        }

        const size = /^\d+$/.test(sizeText)
          ? parseInt(sizeText, 10)
          : responseBody.length;
        const truncated = result.exitCode === 23 || size > MAX_BODY_LENGTH;

        const redactedBody = redact(responseBody);
        const compressedResult = await maybeCompressFetchedBody(
          redactedBody,
          currentUrl,
        );

        return {
          success: true,
          status,
          body: compressedResult.body,
          truncated,
          ...(compressedResult.compressed ? { compressed: true } : {}),
          ...(truncated ? { savedTo: redact(bodyFilePath) } : {}),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          !abortSignal?.aborted &&
          /timed out|timeout|econnrefused|enotfound|fetch failed|sandbox/i.test(
            message,
          )
        ) {
          return runServerSideFetch();
        }
        return {
          success: false,
          error: redact(`Fetch failed: ${message}`),
        };
      }
    }

    return {
      success: false,
      error: "Fetch failed: Too many redirects",
    };
  },
});
