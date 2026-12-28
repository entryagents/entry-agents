import "server-only";
import postgres from "postgres";
import { isDedicatedReplayUrl } from "./turnstile.ts";

type ReplayClient = ReturnType<typeof postgres>;
let replay: { url: string; client: ReplayClient } | undefined;
let inFlight = 0;
let issuanceInFlight = 0;
const MAX_IN_FLIGHT = 32;
const MAX_ISSUANCE_IN_FLIGHT = 8;
// Allow normal chat/title/session/voice bursts and multiple tabs, but bound
// authenticated challenge minting independently of the provider.
const SESSION_ISSUANCE_PER_MINUTE = 60;
const USER_ISSUANCE_PER_MINUTE = 120;

function replayClient(url: string): ReplayClient {
  if (!isDedicatedReplayUrl(url)) throw new Error("Invalid bot replay store");
  if (replay) {
    if (replay.url !== url)
      throw new Error("Bot replay store changed; restart required");
    return replay.client;
  }
  const parsed = new URL(url);
  const client = postgres({
    host: "127.0.0.1",
    port: Number(parsed.port),
    database: "entry_turnstile_replay",
    username: "entry_turnstile_replay",
    password: decodeURIComponent(parsed.password),
    ssl: false,
    fetch_types: false,
    target_session_attrs: "read-write",
    max: 2,
    connect_timeout: 3,
    idle_timeout: 15,
    prepare: false,
    connection: { statement_timeout: 3000, lock_timeout: 3000 },
    // Never print connection parameters or SQL row contents.
    debug: false,
    onnotice: () => undefined,
  });
  replay = { url, client };
  return client;
}

export async function claimTurnstileDigest(
  url: string,
  digest: string,
): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(digest)) return false;
  if (inFlight >= MAX_IN_FLIGHT) return false;
  // Bound queueing as well as server statement time. A late query may have
  // committed after a timeout; this attempt remains denied and the digest
  // must not be released. Keep the queue slot until the actual query settles.
  inFlight++;
  const claim = (async () => {
    try {
      const rows = await replayClient(url)`
        insert into entry_ingress.turnstile_token_replays (token_digest, expires_at)
        values (${digest}, now() + interval '10 minutes')
        on conflict (token_digest) do nothing
        returning token_digest
      `;
      return rows.length === 1;
    } catch {
      return false;
    } finally {
      inFlight--;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      claim,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 5000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Both user and session fixed-window reservations are required. One
 * transaction, user first, so a declined session rolls back the user count.
 * Database time is authoritative across browser devices and app instances.
 * Retain queue slots until actual database work settles, even on timeout.
 */
export async function claimTurnstileIssuance(
  url: string,
  scope: { userDigest: string; sessionDigest: string },
): Promise<boolean> {
  if (
    !/^[a-f0-9]{64}$/.test(scope.userDigest) ||
    !/^[a-f0-9]{64}$/.test(scope.sessionDigest) ||
    scope.userDigest === scope.sessionDigest ||
    inFlight >= MAX_IN_FLIGHT ||
    issuanceInFlight >= MAX_ISSUANCE_IN_FLIGHT
  )
    return false;

  inFlight++;
  issuanceInFlight++;
  const reservation = (async () => {
    try {
      return await replayClient(url).begin(async (tx) => {
        // Transaction timestamp is identical for each scope, including
        // at a minute boundary. No new bucket rows accumulate per minute.
        for (const [digest, limit] of [
          [scope.userDigest, USER_ISSUANCE_PER_MINUTE],
          [scope.sessionDigest, SESSION_ISSUANCE_PER_MINUTE],
        ] as const) {
          const rows = await tx`
            insert into entry_ingress.turnstile_issuance_limits
              (scope_digest, window_start, issuance_count, expires_at)
            values (${digest}, date_trunc('minute', transaction_timestamp()), 1,
              date_trunc('minute', transaction_timestamp()) + interval '5 minutes')
            on conflict (scope_digest) do update
              set window_start = excluded.window_start,
                  issuance_count = case
                    when turnstile_issuance_limits.window_start < excluded.window_start then 1
                    else turnstile_issuance_limits.issuance_count + 1
                  end,
                  expires_at = excluded.expires_at
              where turnstile_issuance_limits.window_start < excluded.window_start
                or (
                  turnstile_issuance_limits.window_start = excluded.window_start
                  and turnstile_issuance_limits.issuance_count < ${limit}
                )
            returning scope_digest
          `;
          if (rows.length !== 1) throw new Error("Challenge unavailable");
        }
        return true;
      });
    } catch {
      return false;
    } finally {
      issuanceInFlight--;
      inFlight--;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reservation,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 5000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
