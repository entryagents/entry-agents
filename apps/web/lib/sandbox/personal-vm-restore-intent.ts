/**
 * Dormant restore-selection contract for a future shared-personal-VM worker.
 * Inputs must come from a single owner-scoped registry transaction, not request
 * fields or guest metadata. This computes intent only: it does not grant access,
 * verify provider bytes, authorize writes/deletion, or dispatch any I/O.
 */
export type PersonalWorkspaceScope = Readonly<{
  kind: "chat" | "project";
  id: string;
}>;

export type PersonalArchivePointer = Readonly<{
  ownerId: string;
  scope: PersonalWorkspaceScope;
  sourceGeneration: string;
  writeId: string;
  key: string;
  bytes: number;
  sha256: string;
}>;

type ScopeBinding = Readonly<{
  ownerId: string;
  chatId: string;
  scope: PersonalWorkspaceScope;
  leaseGeneration: string;
  workspaceGeneration: string;
}>;

type Selection = Readonly<{
  // A server-side demand gate, never inferred from a retained machine or history.
  requiresSandbox: boolean;
  // Effective entitlement, not the user's billing label or request body.
  tier: "free" | "sprint" | "builder" | "scale";
  active: ScopeBinding;
  // The registry may return exactly one row for the active chat binding.
  selected: ScopeBinding | null;
  // A non-null pointer is an explicit lineage from the selected workspace,
  // never a project/session search result or a provider "latest" listing.
  saved: PersonalArchivePointer | null;
  workspaceState: "new" | "saved" | "attached";
  // Verified registry evidence, not a guest assertion. Scope is project-wide
  // only when the registry has intentionally bound both chats to that project.
  attachedEvidence: Omit<ScopeBinding, "chatId"> | null;
  // The selected registry's expected current archive generation, if saved.
  expectedSourceGeneration: string | null;
  // Exact canonical checkpoint head selected in the same transaction.
  expectedWriteId: string | null;
  maxArchiveBytes: number;
}>;

export type PersonalRestoreIntent =
  | Readonly<{ kind: "no-demand" | "not-shared-plan" | "already-attached" }>
  | Readonly<{ kind: "initialize-empty"; binding: ScopeBinding }>
  | Readonly<{
      kind: "restore";
      binding: ScopeBinding;
      archive: PersonalArchivePointer;
    }>
  | Readonly<{ kind: "blocked" }>;

const INVALID_ID_CHARACTER = /[^A-Za-z0-9_-]/;
const INVALID_SHA_CHARACTER = /[^a-f0-9]/;

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !INVALID_ID_CHARACTER.test(value)
  );
}

function isDigest(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 64 &&
    !INVALID_SHA_CHARACTER.test(value)
  );
}

function validScope(scope: unknown): scope is PersonalWorkspaceScope {
  return (
    scope !== null &&
    typeof scope === "object" &&
    "kind" in scope &&
    "id" in scope &&
    (scope.kind === "chat" || scope.kind === "project") &&
    isId(scope.id)
  );
}

function sameScope(
  a: PersonalWorkspaceScope,
  b: PersonalWorkspaceScope,
): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/** Never normalize IDs: two unequal identifiers must never create one key. */
export function personalArchiveKey(
  pointer: Pick<
    PersonalArchivePointer,
    "ownerId" | "scope" | "sourceGeneration" | "writeId"
  >,
): string | null {
  if (
    !isId(pointer.ownerId) ||
    !validScope(pointer.scope) ||
    !isId(pointer.sourceGeneration) ||
    !isId(pointer.writeId)
  ) {
    return null;
  }
  return [
    "personal-vm/v1",
    "owners",
    pointer.ownerId,
    pointer.scope.kind,
    pointer.scope.id,
    pointer.sourceGeneration,
    pointer.writeId + ".tar.gz",
  ].join("/");
}

function validBinding(binding: unknown): binding is ScopeBinding {
  return (
    binding !== null &&
    typeof binding === "object" &&
    "ownerId" in binding &&
    "chatId" in binding &&
    "scope" in binding &&
    "leaseGeneration" in binding &&
    "workspaceGeneration" in binding &&
    isId(binding.ownerId) &&
    isId(binding.chatId) &&
    validScope(binding.scope) &&
    (binding.scope.kind !== "chat" || binding.scope.id === binding.chatId) &&
    isId(binding.leaseGeneration) &&
    isId(binding.workspaceGeneration)
  );
}

function sameBinding(a: ScopeBinding, b: ScopeBinding): boolean {
  return (
    a.ownerId === b.ownerId &&
    a.chatId === b.chatId &&
    sameScope(a.scope, b.scope) &&
    a.leaseGeneration === b.leaseGeneration &&
    a.workspaceGeneration === b.workspaceGeneration
  );
}

function copyBinding(binding: ScopeBinding): ScopeBinding {
  return Object.freeze({
    ownerId: binding.ownerId,
    chatId: binding.chatId,
    scope: Object.freeze({ kind: binding.scope.kind, id: binding.scope.id }),
    leaseGeneration: binding.leaseGeneration,
    workspaceGeneration: binding.workspaceGeneration,
  });
}

export function selectPersonalRestoreIntent(
  input: Selection,
): PersonalRestoreIntent {
  // Text/history never even inspects any workspace/backup metadata.
  if (input.requiresSandbox === false) return { kind: "no-demand" };
  if (input.requiresSandbox !== true) return { kind: "blocked" };
  if (input.tier === "builder" || input.tier === "scale") {
    return { kind: "not-shared-plan" };
  }
  if (input.tier !== "free" && input.tier !== "sprint") {
    return { kind: "blocked" };
  }
  const selected = input.selected;
  if (
    !selected ||
    !validBinding(input.active) ||
    !validBinding(selected) ||
    !sameBinding(input.active, selected)
  ) {
    return { kind: "blocked" };
  }

  // An attached state must be established by the durable registry and
  // verified guest restore receipt before invoking this selector.
  if (input.workspaceState === "attached") {
    const evidence = input.attachedEvidence;
    return evidence &&
      evidence.ownerId === selected.ownerId &&
      validScope(evidence.scope) &&
      sameScope(evidence.scope, selected.scope) &&
      evidence.leaseGeneration === selected.leaseGeneration &&
      evidence.workspaceGeneration === selected.workspaceGeneration
      ? { kind: "already-attached" }
      : { kind: "blocked" };
  }
  if (input.attachedEvidence !== null) return { kind: "blocked" };

  const pointer = input.saved;
  if (input.workspaceState === "new") {
    return pointer === null &&
      input.expectedSourceGeneration === null &&
      input.expectedWriteId === null
      ? { kind: "initialize-empty", binding: copyBinding(selected) }
      : { kind: "blocked" };
  }
  if (
    input.workspaceState !== "saved" ||
    !pointer ||
    !isId(input.expectedSourceGeneration) ||
    !isId(input.expectedWriteId) ||
    pointer.ownerId !== selected.ownerId ||
    !validScope(pointer.scope) ||
    !sameScope(pointer.scope, selected.scope) ||
    pointer.sourceGeneration !== input.expectedSourceGeneration ||
    pointer.writeId !== input.expectedWriteId ||
    !isId(pointer.sourceGeneration) ||
    !isId(pointer.writeId) ||
    !isDigest(pointer.sha256) ||
    !Number.isSafeInteger(input.maxArchiveBytes) ||
    input.maxArchiveBytes <= 0 ||
    !Number.isSafeInteger(pointer.bytes) ||
    pointer.bytes <= 0 ||
    pointer.bytes > input.maxArchiveBytes ||
    personalArchiveKey(pointer) !== pointer.key
  ) {
    // Never try another workspace, synthesize an empty one, or return provider
    // identifiers that could reveal private backups.
    return { kind: "blocked" };
  }
  return {
    kind: "restore",
    binding: copyBinding(selected),
    archive: Object.freeze({
      ownerId: pointer.ownerId,
      scope: Object.freeze({ kind: pointer.scope.kind, id: pointer.scope.id }),
      sourceGeneration: pointer.sourceGeneration,
      writeId: pointer.writeId,
      key: pointer.key,
      bytes: pointer.bytes,
      sha256: pointer.sha256,
    }),
  };
}
