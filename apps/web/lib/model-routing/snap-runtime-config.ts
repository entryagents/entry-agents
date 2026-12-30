import "server-only";
import { createHash } from "node:crypto";

export const SNAP_TRAINING_CONSENT = "atlas-own-native-decisions-v1";
export const SNAP_PILOT_CONSENT = "coarse-state-shadow-v1";
export const SNAP_PILOT_RESERVE_MICROS = 16_000;
export const SNAP_PILOT_MAX_ATTEMPTS = 100;
export const SNAP_PILOT_BUDGET_ID = "native-snap-shadow-v1";

export type SnapPilotConfig = {
  ownerId: string;
  apiKey: string;
  capMicros: number;
};

/** Dedicated lifetime sponsor pilot, never an evaluation or language key.
 * Configuration alone cannot authorize a request: verified admin ownership,
 * explicit persisted consent and active turn admission are required again. */
export function getSnapPilotConfig(
  env: NodeJS.ProcessEnv = process.env,
): SnapPilotConfig | null {
  if (env.ENTRY_SNAP_RUNTIME_ENABLED !== "1") return null;
  const ownerId = env.ENTRY_SNAP_RUNTIME_OWNER_ID;
  const apiKey = env.ENTRY_SNAP_RUNTIME_KEY;
  const rawCap = env.ENTRY_SNAP_RUNTIME_CAP_MICROS;
  const evaluationFingerprint = env.ENTRY_SNAP_EVALUATION_KEY_FINGERPRINT;
  if (
    !ownerId ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
    !apiKey ||
    !/^[A-Za-z0-9_-]{16,256}$/.test(apiKey) ||
    !rawCap ||
    !/^[1-9][0-9]{0,6}$/.test(rawCap) ||
    !evaluationFingerprint ||
    evaluationFingerprint.length !== 64 ||
    !/^[a-f0-9]{64}$/.test(evaluationFingerprint)
  )
    return null;
  const capMicros = Number(rawCap);
  if (
    !Number.isSafeInteger(capMicros) ||
    capMicros < SNAP_PILOT_RESERVE_MICROS ||
    capMicros > 1_000_000
  )
    return null;
  const digest = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  // Reject accidental reuse of a configured synthetic benchmark or general
  // language gateway key. No secret, digest or derived key ID leaves memory.
  const runtimeFingerprint = digest(apiKey);
  if (
    runtimeFingerprint === evaluationFingerprint ||
    (env.ENTRY_SNAP_EVALUATION_KEY &&
      digest(env.ENTRY_SNAP_EVALUATION_KEY) !== evaluationFingerprint) ||
    [env.ENTRY_SNAP_EVALUATION_KEY, env.GATEWAY_API_KEY].some(
      (key) => key && digest(key) === runtimeFingerprint,
    )
  )
    return null;
  return { ownerId, apiKey, capMicros };
}
