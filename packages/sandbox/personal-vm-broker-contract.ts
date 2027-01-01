/** Dormant complete-mediation inventory. Every Sandbox member must be classified
 * explicitly before a new raw adapter capability can enter this design.
 *
 * This is not an implementation, guest attestation, operation grant or
 * permission to use the existing Sandbox interface on a shared physical VM.
 * No caller should dispatch any operation based on this module.
 */
import type { Sandbox } from "./interface.ts";

type Disposition =
  | "derived-metadata"
  | "foreground-broker"
  | "deferred-broker"
  | "owner-controller"
  | "unavailable";

export const PERSONAL_VM_BROKER_CONTRACT_VERSION = 1 as const;

const members = Object.freeze({
  // Only trusted server- or broker-derived metadata may be used. These are
  // not direct reads from a legacy adapter or an untrusted guest.
  type: "derived-metadata",
  workingDirectory: "derived-metadata",
  currentBranch: "foreground-broker",
  env: "unavailable",
  hooks: "unavailable",
  environmentDetails: "derived-metadata",
  host: "unavailable",
  expiresAt: "owner-controller",
  timeout: "owner-controller",

  // Minimal future broker cohort: bounded scope-aware filesystem operations
  // and foreground exec, with exact cancellation and durable writer ownership.
  readWorkspaceFile: "foreground-broker",
  writeWorkspaceFile: "foreground-broker",
  readFile: "foreground-broker",
  readFileBuffer: "foreground-broker",
  writeFile: "foreground-broker",
  writeFileBuffer: "foreground-broker",
  stat: "foreground-broker",
  access: "foreground-broker",
  mkdir: "foreground-broker",
  readdir: "foreground-broker",
  exec: "foreground-broker",
  killCommand: "foreground-broker",

  // Detached descendants and shared VM network endpoints need additional
  // scoped process/service leases and an authenticated scoped proxy.
  execDetached: "deferred-broker",
  domain: "deferred-broker",
  exposePort: "deferred-broker",
  unexposePort: "deferred-broker",
  listExposedPorts: "deferred-broker",
  exposeProxy: "deferred-broker",
  listProxies: "deferred-broker",

  // Existing token setters and global archive methods are not confined to a
  // scope. A different trusted implementation is required; never reuse them.
  setGitHubAuthToken: "unavailable",
  setVercelAuthToken: "unavailable",
  packWorkspacePayload: "unavailable",
  restoreWorkspacePayload: "unavailable",
  snapshot: "unavailable",
  createCheckpoint: "unavailable",
  listCheckpoints: "unavailable",
  restoreCheckpoint: "unavailable",
  deleteCheckpoint: "unavailable",
  fork: "unavailable",
  getLogs: "unavailable",

  // Only an account-level trusted controller can inspect or change the VM.
  // These classifications do not authorize those lifecycle operations.
  stop: "owner-controller",
  destroy: "owner-controller",
  extendTimeout: "owner-controller",
  resize: "owner-controller",
  setEgressAllow: "owner-controller",
  getInfo: "owner-controller",
  getState: "owner-controller",
} as const satisfies Readonly<Record<keyof Sandbox, Disposition>>);

export function describePersonalVmBrokerMember(member: unknown): Readonly<{
  disposition: Disposition;
  dispatchAllowed: false;
}> {
  const disposition =
    typeof member === "string" && Object.hasOwn(members, member)
      ? members[member as keyof Sandbox]
      : "unavailable";
  // Every member is denied until the provider-side isolation and operation
  // authority exist. No function parameter can activate this staged design.
  return Object.freeze({ disposition, dispatchAllowed: false });
}
