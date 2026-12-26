import { lookup } from "node:dns/promises";

export const MAX_WEB_REDIRECTS = 5;
export const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
export const MAX_HOST_FETCH_BYTES = 512 * 1024;

export type WebDnsResolver = (
  hostname: string,
) => Promise<readonly { address: string }[]>;

/** Race DNS or stream reads against caller cancellation (DNS itself is not abortable). */
function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const clean = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      clean();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    operation
      .then((value) => {
        clean();
        resolve(value);
      })
      .catch((error: unknown) => {
        clean();
        reject(error);
      });
    if (signal.aborted) abort();
  });
}

type Ipv4Address = [number, number, number, number];
type Ipv6Address = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

function normalizeHostname(hostname: string): string {
  const lowerHostname = hostname.toLowerCase();

  if (lowerHostname.startsWith("[") && lowerHostname.endsWith("]")) {
    return lowerHostname.slice(1, -1);
  }

  return lowerHostname;
}

export function parseIpv4Address(hostname: string): Ipv4Address | null {
  const octets = hostname.split(".");

  if (octets.length !== 4) {
    return null;
  }

  const parsed: number[] = [];

  for (const octet of octets) {
    if (!/^\d+$/.test(octet)) {
      return null;
    }

    const value = Number(octet);
    if (value < 0 || value > 255) {
      return null;
    }

    parsed.push(value);
  }

  return [parsed[0] ?? 0, parsed[1] ?? 0, parsed[2] ?? 0, parsed[3] ?? 0];
}

/**
 * Rewrites a trailing embedded IPv4 dotted-quad (RFC 4291's standard
 * textual form for IPv4-mapped/compatible addresses, e.g.
 * "::ffff:192.168.1.1") into two plain hex groups ("::ffff:c0a8:101")
 * so the rest of this parser -- which only understands hex groups --
 * can handle it. Returns the input unchanged if there's no embedded
 * IPv4 tail to rewrite.
 *
 * SECURITY FIX (2026-08-27, pentest finding): without this, an
 * address like "::ffff:192.168.1.1" -- the form dns.lookup() and
 * `getent ahosts` actually hand back for IPv4-mapped IPv6 answers --
 * failed to parse as an IPv6 address at all (the dotted tail doesn't
 * match the hex-group regex below), so isPrivateIpv6Address silently
 * returned false instead of correctly resolving it to the (very
 * possibly private) mapped IPv4 address. A DNS answer in this form
 * sailed straight through every consumer of isPrivateHost/isAllowedWebUrl
 * (web_fetch tool, and the MCP self-serve server URL SSRF guard) as
 * "public" even when it mapped to 127.0.0.1, 192.168.x.x, etc.
 */
function rewriteEmbeddedIpv4Tail(hostname: string): string {
  const lastColon = hostname.lastIndexOf(":");
  if (lastColon === -1) {
    return hostname;
  }

  const tail = hostname.slice(lastColon + 1);
  if (!tail.includes(".")) {
    return hostname;
  }

  const octets = parseIpv4Address(tail);
  if (!octets) {
    return hostname;
  }

  const highGroup = ((octets[0] << 8) | octets[1]).toString(16);
  const lowGroup = ((octets[2] << 8) | octets[3]).toString(16);

  return `${hostname.slice(0, lastColon)}:${highGroup}:${lowGroup}`;
}

export function parseIpv6Address(rawHostname: string): Ipv6Address | null {
  const hostname = rewriteEmbeddedIpv4Tail(rawHostname);
  const [head = "", tail = "", ...extra] = hostname.split("::");

  if (extra.length > 0) {
    return null;
  }

  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missingParts = hostname.includes("::")
    ? 8 - headParts.length - tailParts.length
    : 0;

  if (missingParts < 0) {
    return null;
  }

  const parts = [
    ...headParts,
    ...Array.from({ length: missingParts }, () => "0"),
    ...tailParts,
  ];

  if (parts.length !== 8) {
    return null;
  }

  const parsed: number[] = [];

  for (const part of parts) {
    if (!/^[\da-f]{1,4}$/i.test(part)) {
      return null;
    }

    parsed.push(Number.parseInt(part, 16));
  }

  return [
    parsed[0] ?? 0,
    parsed[1] ?? 0,
    parsed[2] ?? 0,
    parsed[3] ?? 0,
    parsed[4] ?? 0,
    parsed[5] ?? 0,
    parsed[6] ?? 0,
    parsed[7] ?? 0,
  ];
}

function isPrivateIpv4Address(hostname: string): boolean {
  const octets = parseIpv4Address(hostname);

  if (!octets) {
    return false;
  }

  const [first, second, third] = octets;

  return (
    first === 0 || // 0.0.0.0/8 ("this host on this network")
    first === 10 || // 10.0.0.0/8 (RFC 1918)
    (first === 100 && second >= 64 && second <= 127) || // 100.64.0.0/10 (CGNAT, RFC 6598)
    first === 127 || // 127.0.0.0/8 (loopback)
    (first === 169 && second === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (first === 172 && second >= 16 && second <= 31) || // 172.16.0.0/12 (RFC 1918)
    (first === 192 && second === 0 && third === 0) || // 192.0.0.0/24 (IETF protocol assignments)
    (first === 192 && second === 0 && third === 2) || // 192.0.2.0/24 (TEST-NET-1)
    (first === 192 && second === 88 && third === 99) || // 192.88.99.0/24 (deprecated 6to4 relay)
    (first === 192 && second === 168) || // 192.168.0.0/16 (RFC 1918)
    (first === 198 && (second === 18 || second === 19)) || // 198.18.0.0/15 (benchmarking)
    (first === 198 && second === 51 && third === 100) || // 198.51.100.0/24 (TEST-NET-2)
    (first === 203 && second === 0 && third === 113) || // 203.0.113.0/24 (TEST-NET-3)
    first >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  );
}

function getIpv4MappedIpv6Address(groups: Ipv6Address): string | null {
  const isMappedIpv4 =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;

  if (!isMappedIpv4) {
    return null;
  }

  return [
    groups[6] >> 8,
    groups[6] & 0xff,
    groups[7] >> 8,
    groups[7] & 0xff,
  ].join(".");
}

function getIpv4CompatibleIpv6Address(groups: Ipv6Address): string | null {
  const isCompatibleIpv4 = groups.slice(0, 6).every((group) => group === 0);
  if (!isCompatibleIpv4) {
    return null;
  }
  if (groups[6] === 0 && groups[7] <= 1) {
    return null;
  }
  return [
    groups[6] >> 8,
    groups[6] & 0xff,
    groups[7] >> 8,
    groups[7] & 0xff,
  ].join(".");
}

function isPrivateIpv6Address(hostname: string): boolean {
  const groups = parseIpv6Address(hostname);

  if (!groups) {
    return false;
  }

  const ipv4MappedAddress = getIpv4MappedIpv6Address(groups);

  if (ipv4MappedAddress) {
    return isPrivateIpv4Address(ipv4MappedAddress);
  }

  const ipv4CompatibleAddress = getIpv4CompatibleIpv6Address(groups);
  if (ipv4CompatibleAddress && isPrivateIpv4Address(ipv4CompatibleAddress)) {
    return true;
  }

  const isUnspecified = groups.every((group) => group === 0);
  const isLoopback =
    groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
  const isUniqueLocal = (groups[0] & 0xfe00) === 0xfc00;
  const isLinkLocal = (groups[0] & 0xffc0) === 0xfe80;
  const isMulticast = (groups[0] & 0xff00) === 0xff00;
  const isDocumentation = groups[0] === 0x2001 && groups[1] === 0x0db8;
  const isDiscardOnly =
    groups[0] === 0x0100 && groups.slice(1, 4).every((group) => group === 0);

  return (
    isUnspecified ||
    isLoopback ||
    isUniqueLocal ||
    isLinkLocal ||
    isMulticast ||
    isDocumentation ||
    isDiscardOnly
  );
}

export function isPrivateHost(hostname: string): boolean {
  const normalizedHostname = normalizeHostname(hostname);

  return (
    normalizedHostname === "localhost" ||
    isPrivateIpv4Address(normalizedHostname) ||
    isPrivateIpv6Address(normalizedHostname)
  );
}

export function isAllowedWebUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  return !isPrivateHost(parsed.hostname);
}

/** Validate every outbound host, including every manual redirect hop.
 * Node's global fetch still performs its own resolution; this preserves the
 * web_fetch policy but is not a transport-level DNS pin. */
export async function validatePublicWebUrl(
  value: string,
  signal?: AbortSignal,
  resolve: WebDnsResolver = (hostname) => lookup(hostname, { all: true }),
): Promise<URL> {
  signal?.throwIfAborted();
  if (!isAllowedWebUrl(value)) {
    throw new Error("URL must use http(s) and a public host");
  }
  const parsed = new URL(value);
  const hostname = normalizeHostname(parsed.hostname);
  if (!parseIpv4Address(hostname) && !parseIpv6Address(hostname)) {
    let records: readonly { address: string }[];
    try {
      records = await abortable(resolve(hostname), signal);
    } catch {
      signal?.throwIfAborted();
      throw new Error("Unable to resolve host");
    }
    if (
      records.length === 0 ||
      records.some((record) => isPrivateHost(record.address))
    ) {
      throw new Error("URL resolves to a private or internal host");
    }
  }
  signal?.throwIfAborted();
  return parsed;
}

/** Read only a bounded decoded prefix; never buffer the entire response. */
export async function readBoundedWebBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ rawText: string; hitByteCap: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    signal?.throwIfAborted();
    return { rawText: "", hitByteCap: false };
  }
  const decoder = new TextDecoder();
  let rawText = "";
  let totalBytes = 0;
  let hitByteCap = false;
  let finished = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await abortable(reader.read(), signal);
      if (done) {
        finished = true;
        break;
      }
      if (!value) continue;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        rawText += decoder.decode(value.subarray(0, remaining), {
          stream: true,
        });
        hitByteCap = true;
        break;
      }
      totalBytes += value.byteLength;
      rawText += decoder.decode(value, { stream: true });
    }
    rawText += decoder.decode();
    signal?.throwIfAborted();
    return { rawText, hitByteCap };
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Never leave a discarded redirect or error response downloading in background. */
export function discardWebBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}
