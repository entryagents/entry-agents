/** Pure workflow policy shared by Node and deterministic Workflow engines.
 * Never import resource-profile.ts (which reads process.env) at runtime here.
 */
import type { EntryAgentsResourceProfile } from "../deployment/resource-profile";

/** Buffer for sandbox expiry checks (10 seconds) */
export const SANDBOX_EXPIRES_BUFFER_MS = 10 * 1000;

/** Minimum sleep between lifecycle workflow loop iterations (5 seconds) */
export const SANDBOX_LIFECYCLE_MIN_SLEEP_MS = 5 * 1000;

/**
 * Backoff base for retrying a *failed* sandbox migration (30 seconds),
 * doubled per consecutive failure and capped at
 * SANDBOX_MIGRATION_RETRY_MAX_MS. Added 2026-08-29: previously a failed
 * migration just looped back through the same SANDBOX_LIFECYCLE_MIN_SLEEP_MS
 * (5s) floor as a normal wake-and-recheck tick, meaning a migration that
 * kept failing (e.g. a transient pack/restore error, or a genuinely
 * unreachable old sandbox) hot-retried an expensive pack+create+restore
 * sequence every 5 seconds with no backoff and no limit -- hammering
 * Vercel's sandbox APIs and burning workflow steps indefinitely. See
 * lib/sandbox/migration.ts + apps/web/app/workflows/sandbox-lifecycle.ts.
 */
export const SANDBOX_MIGRATION_RETRY_BASE_MS = 30 * 1000;

/** Cap on the exponential migration-retry backoff (2 minutes). */
export const SANDBOX_MIGRATION_RETRY_MAX_MS = 2 * 60 * 1000;

/**
 * Give up auto-retrying a migration after this many consecutive
 * failures. At that point the sandbox has almost certainly already hit
 * its real hard cap anyway (backoff schedule: 30s+60s+120s+120s+120s
 * ~= 7.5 min, already inside the 15-min SANDBOX_MIGRATION_LEAD_MS
 * headroom) -- further attempts are pointless. The session is left in
 * lifecycleState "failed" (existing "Connection issue" UI already
 * handles this) instead of hot-looping forever.
 */
export const SANDBOX_MIGRATION_MAX_ATTEMPTS = 5;

/** New lifecycle runs receive the profile in their durable input. Missing
 * profile denotes a legacy run: use the conservative Hobby bounds instead of
 * reading mutable deployment settings during replay. */
export function getLifecycleRunLimits(profile?: EntryAgentsResourceProfile) {
  const standard = profile === "standard";
  return {
    maxIterations: standard ? 60 : 12,
    maxDurationMs: (standard ? 6 : 2) * 60 * 60 * 1000,
  };
}
