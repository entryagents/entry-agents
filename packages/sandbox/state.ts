import type { LocalState } from "./local/state.ts";
import type { BoxdState } from "./boxd/state.ts";
import type { Source } from "./types.ts";

/** Legacy state shape retained only for migrating retired Modal rows to Boxd. */
export interface ModalState {
  sandboxId?: string;
  volumeName?: string;
  source?: Source;
  expiresAt?: number;
  createdAt?: number;
}

/** Legacy state shape retained only for migrating retired Novita rows to Boxd. */
export interface NovitaState {
  sandboxId: string;
  template?: string;
  source?: Source;
  expiresAt?: number;
  createdAt?: number;
}

/**
 * Unified sandbox state type. Use the `type` discriminator to determine
 * which sandbox implementation to use. Persisted verbatim in
 * `sessions.sandbox_state` (jsonb), so the discriminator is the durable
 * record of which provider owns a session.
 *
 * "boxd" -- persistent hardware-isolated Linux workspace machine.
 *
 * "novita" -- retired legacy Firecracker microVM state (auto-migrates to Boxd).
 *
 * "modal" -- retired legacy Modal container state (auto-migrates to Boxd).
 *
 * "local" -- plain local directory + child_process, no remote
 * provisioning. Only used by local dev/test tooling.
 */
export type SandboxState =
  | ({ type: "boxd" } & BoxdState)
  | ({ type: "novita" } & NovitaState)
  | ({ type: "modal" } & ModalState)
  | ({ type: "local" } & LocalState);

/** Reserved, server-owned marker for a future per-scope personal VM. Even
 * malformed/null markers must never be interpreted as the legacy global root. */
export function hasPersonalWorkspaceMarker(state: unknown): boolean {
  return (
    state !== null &&
    typeof state === "object" &&
    Object.hasOwn(state, "personalWorkspace")
  );
}

/** Legacy adapters must fail before erasing a reserved marker or performing I/O.
 * This rejects unsupported attachment; it does not authorize any guest operation. */
export function assertLegacyWorkspaceState(state: unknown): void {
  if (hasPersonalWorkspaceMarker(state)) {
    throw new Error("Personal workspace requires scoped recovery.");
  }
}
