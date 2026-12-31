import { lookup } from "node:dns/promises";
import {
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { validatePublicWebUrl, type WebDnsResolver } from "./web-fetch-safety";

/** Public read-only transport: connect to a previously validated address for
 * this exact URL, while keeping the original host and TLS verification/SNI.
 * Unlike global fetch, the actual transport cannot independently resolve DNS.
 * Redirects are not followed here; the caller revalidates each hop. */
export async function pinnedPublicReadOptions(
  url: string,
  options: {
    method: string;
    headers?: Record<string, string>;
    signal: AbortSignal;
  },
  resolve: WebDnsResolver = (hostname) => lookup(hostname, { all: true }),
): Promise<{
  parsed: URL;
  requestOptions: RequestOptions & {
    autoSelectFamily: false;
    rejectUnauthorized?: true;
    servername?: string;
  };
}> {
  if (options.method !== "GET" && options.method !== "HEAD")
    throw new Error("Public research requires GET or HEAD");
  let addresses: readonly { address: string }[] = [];
  const parsed = await validatePublicWebUrl(
    url,
    options.signal,
    async (hostname) => {
      addresses = await resolve(hostname);
      if (addresses.some((record) => isIP(record.address) === 0))
        throw new Error("Invalid resolved address");
      return addresses;
    },
  );
  if (parsed.username || parsed.password)
    throw new Error("Public URL credentials are not allowed");
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  const address = isIP(hostname) ? hostname : addresses[0]?.address;
  if (!address) throw new Error("No verified public address");
  const family = isIP(address);
  if (family !== 4 && family !== 6)
    throw new Error("No verified public address");
  const pin: LookupFunction = (requested, lookupOptions, callback) => {
    if (requested.toLowerCase() !== hostname.toLowerCase()) {
      callback(new Error("Unexpected DNS hostname"), "", 0);
    } else if (lookupOptions.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
  // Do not accept caller-controlled routing or HTTP framing. Force identity
  // encoding so decoded-body bounds remain meaningful without decompression.
  const headers = new Headers(options.headers);
  for (const name of [
    "host",
    "connection",
    "proxy-connection",
    "proxy-authorization",
    "transfer-encoding",
    "content-length",
    "upgrade",
    "te",
    "trailer",
    "expect",
  ])
    headers.delete(name);
  headers.set("accept-encoding", "identity");
  return {
    parsed,
    requestOptions: {
      method: options.method,
      headers: Object.fromEntries(headers),
      signal: options.signal,
      agent: false,
      lookup: pin,
      family,
      autoSelectFamily: false,
      ...(parsed.protocol === "https:"
        ? {
            rejectUnauthorized: true as const,
            ...(!isIP(hostname) ? { servername: hostname } : {}),
          }
        : {}),
    },
  };
}

export async function fetchPinnedPublicRead(
  url: string,
  options: {
    method: string;
    headers?: Record<string, string>;
    signal: AbortSignal;
  },
): Promise<{ parsed: URL; response: Response }> {
  const { parsed, requestOptions } = await pinnedPublicReadOptions(
    url,
    options,
  );
  const send = parsed.protocol === "https:" ? httpsRequest : httpRequest;
  const response = await new Promise<Response>((resolve, reject) => {
    const receive = (message: IncomingMessage) => {
      try {
        const status = message.statusCode;
        if (!status || status < 200 || status > 599)
          throw new Error("Invalid public HTTP response");
        const headers = new Headers();
        for (const [name, value] of Object.entries(message.headers)) {
          if (typeof value === "string") headers.append(name, value);
          else if (Array.isArray(value))
            for (const item of value) headers.append(name, item);
        }
        const hasBody =
          options.method !== "HEAD" && ![204, 205, 304].includes(status);
        const encoding = headers.get("content-encoding");
        if (hasBody && encoding && encoding.toLowerCase() !== "identity")
          throw new Error(
            "Public response requires unsupported content encoding",
          );
        const body = hasBody
          ? (Readable.toWeb(message) as unknown as ReadableStream<Uint8Array>)
          : null;
        if (!hasBody) message.destroy();
        resolve(new Response(body, { status, headers }));
      } catch (error) {
        message.destroy();
        reject(error);
      }
    };
    const request = send(parsed, requestOptions, receive);
    request.once("error", reject);
    request.end();
  });
  return { parsed, response };
}
