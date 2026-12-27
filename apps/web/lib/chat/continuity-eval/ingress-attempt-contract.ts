/**
 * Offline contract model only. No DB adapter, runtime import or effect
 * executor. Each transition is proposed against one commit-ordered chat
 * snapshot; a future adapter must enforce the scope/revision CAS and persist
 * state and receipts atomically before acting on new authorization.
 */
export type Scope = Readonly<{
  tenantId: string;
  sessionId: string;
  chatId: string;
  ownershipEpoch: string;
}>;

export type Status =
  | "pending"
  | "prepared"
  | "dispatching"
  | "dispatch_unknown"
  | "run_bound"
  | "running"
  | "cancel_requested"
  | "cancelled"
  | "completed"
  | "failed";

export type DispatchProtocol =
  | Readonly<{ kind: "unverified" }>
  | Readonly<{
      kind: "retained_hook";
      // Opaque fixture identity, never a real bearer Hook token.
      tokenId: string;
      retainUntilMs: number;
      capabilityScopeId: string;
      capabilityEpoch: string;
    }>;

export type Attempt = Readonly<{
  id: string;
  commandId: string;
  userMessageId: string;
  payloadHash: string;
  mode: "new" | "regenerate";
  scope: Scope;
  status: Status;
  reservationId: string | null;
  protocol: DispatchProtocol | null;
  dispatchCount: number;
  hookRecoveryInvalidated: boolean;
  runId: string | null;
  gateId: string | null;
  prepared: boolean;
}>;

export type Snapshot = Readonly<{
  scope: Scope;
  revision: number;
  /** Admission/effect entitlement, not ownership authorization. */
  eligibleInteractive: boolean;
  legacyStreamId: string | null;
  currentAttemptId: string | null;
  attempts: readonly Attempt[];
}>;

type Admission = {
  type: "admit";
  attemptId: string;
  commandId: string;
  userMessageId: string;
  payloadHash: string;
  mode: Attempt["mode"];
};
type Target = { attemptId: string };
type Reserved = Target & { reservationId: string };
type VerifiedOwner = Reserved & {
  runId: string;
  // A future trusted adapter has to verify exact scope/attempt/reservation
  // from authenticated run arguments or a retained Hook owner + metadata.
  ownerAttested: boolean;
};
type Action =
  | Admission
  | (Target & {
      type: "prepare";
      row: { chatId: string; id: string; role: "user" | "assistant" };
      provenance: "direct" | "existing" | "queue_or_unknown";
    })
  | (Target & {
      type: "reserve_dispatch";
      reservationId: string;
      protocol: DispatchProtocol;
    })
  | (Reserved & {
      type: "dispatch_unknown";
      dispatchOrdinal: number;
      reason:
        | "transport_unknown"
        | "world_contract_failure"
        | "capability_changed";
    })
  | (Reserved & {
      type: "recover_hook_dispatch";
      tokenId: string;
      // Hypothetical independently attested bound, not elapsed time or
      // a local HTTP timeout. No deployment adapter currently proves it.
      latestPossibleAdmissionAtMs: number;
      nowMs: number;
      capabilityAttested: boolean;
      capabilityScopeId: string;
      capabilityEpoch: string;
      capabilityValidUntilMs: number;
      noEarlyReleaseAttested: boolean;
    })
  | (VerifiedOwner & { type: "observe_run" })
  | (VerifiedOwner & {
      type: "claim_gate";
      gateId: string;
      executorAttested: boolean;
    })
  | (Target & { type: "stop" })
  | (Target & { type: "fail_before_dispatch" })
  | (VerifiedOwner & {
      type: "terminal";
      status: "cancelled" | "completed" | "failed";
      terminalAttested: boolean;
    });

export type Command = Action & {
  scope: Scope;
  expectedRevision: number;
};

export type Outcome =
  | "accepted"
  | "receipt"
  | "prepared"
  | "dispatch_reserved"
  | "unknown_recorded"
  | "hook_recovery_reserved"
  | "run_observed"
  | "gate_claimed"
  | "gate_replayed"
  | "cancelled"
  | "cancel_requested"
  | "terminal"
  | "conflict"
  | "stale"
  | "not_found"
  | "invalid"
  | "blocked"
  | "reconcile_required";

export type Evaluation = Readonly<{
  snapshot: Snapshot;
  outcome: Outcome;
  attemptId?: string;
}>;

const terminal = (status: Status) =>
  status === "cancelled" || status === "completed" || status === "failed";
const sameScope = (a: Scope, b: Scope) =>
  a.tenantId === b.tenantId &&
  a.sessionId === b.sessionId &&
  a.chatId === b.chatId &&
  a.ownershipEpoch === b.ownershipEpoch;
const boundedId = (value: string) =>
  typeof value === "string" &&
  value.length > 0 &&
  new TextEncoder().encode(value).byteLength <= 256 &&
  !value.includes("\0");
const epochMs = (value: number) => Number.isSafeInteger(value) && value >= 0;

export function evaluateIngress(
  snapshot: Snapshot,
  command: Command,
): Evaluation {
  const unchanged = (outcome: Outcome, attemptId?: string): Evaluation => ({
    snapshot,
    outcome,
    ...(attemptId === undefined ? {} : { attemptId }),
  });
  // Scope is deliberately checked before receipt lookup: a stale tenant must
  // not learn the previous account's receipt or act on a transferred chat.
  if (!sameScope(snapshot.scope, command.scope)) return unchanged("not_found");
  // A revoked admission/effect entitlement cannot prevent a same-scope
  // owner from stopping or reconciling work that already exists. Unknown
  // dispatch recording and pre-dispatch failure are settlement bookkeeping,
  // not fresh work. The exact attempt/revision guards below still apply.
  if (
    !snapshot.eligibleInteractive &&
    (command.type === "admit" ||
      command.type === "prepare" ||
      command.type === "reserve_dispatch" ||
      command.type === "recover_hook_dispatch" ||
      command.type === "claim_gate")
  )
    return unchanged("blocked");
  const commit = (
    attempt: Attempt,
    outcome: Outcome,
    fresh = false,
  ): Evaluation => ({
    snapshot: {
      ...snapshot,
      revision: snapshot.revision + 1,
      currentAttemptId: terminal(attempt.status) ? null : attempt.id,
      attempts: fresh
        ? [...snapshot.attempts, attempt]
        : snapshot.attempts.map((a) => (a.id === attempt.id ? attempt : a)),
    },
    outcome,
    attemptId: attempt.id,
  });
  if (command.type === "admit") {
    if (
      !boundedId(command.attemptId) ||
      !boundedId(command.commandId) ||
      command.attemptId === command.commandId ||
      !boundedId(command.userMessageId) ||
      !/^[0-9a-f]{64}$/.test(command.payloadHash)
    )
      return unchanged("invalid");
    const prior = snapshot.attempts.find(
      (a) => a.commandId === command.commandId,
    );
    if (prior) {
      if (!sameScope(prior.scope, command.scope)) return unchanged("not_found");
      if (
        prior.payloadHash !== command.payloadHash ||
        prior.userMessageId !== command.userMessageId ||
        prior.mode !== command.mode
      )
        return unchanged("conflict");
      return unchanged("receipt", prior.id);
    }
    if (command.expectedRevision !== snapshot.revision)
      return unchanged("stale");
    if (
      snapshot.currentAttemptId !== null ||
      snapshot.legacyStreamId !== null ||
      snapshot.attempts.some((a) => !terminal(a.status))
    )
      return unchanged("blocked");
    if (snapshot.attempts.some((a) => a.id === command.attemptId))
      return unchanged("conflict");
    const previousForMessage = snapshot.attempts.filter(
      (a) =>
        sameScope(a.scope, command.scope) &&
        a.userMessageId === command.userMessageId,
    );
    if (
      command.mode === "new"
        ? previousForMessage.length > 0
        : !previousForMessage.some((a) => terminal(a.status))
    )
      return unchanged("conflict");
    return commit(
      {
        id: command.attemptId,
        commandId: command.commandId,
        userMessageId: command.userMessageId,
        payloadHash: command.payloadHash,
        mode: command.mode,
        scope: { ...command.scope },
        status: "pending",
        reservationId: null,
        protocol: null,
        dispatchCount: 0,
        hookRecoveryInvalidated: false,
        runId: null,
        gateId: null,
        prepared: false,
      },
      "accepted",
      true,
    );
  }

  const attempt = snapshot.attempts.find((a) => a.id === command.attemptId);
  if (!attempt || !sameScope(attempt.scope, command.scope))
    return unchanged("not_found");
  // A terminal retry can read its receipt but never mutate the new current
  // attempt, even after a later regeneration became active.
  if (terminal(attempt.status)) {
    if (
      command.type === "terminal" &&
      (!command.ownerAttested ||
        !command.terminalAttested ||
        attempt.runId === null ||
        command.runId !== attempt.runId ||
        command.reservationId !== attempt.reservationId ||
        command.status !== attempt.status)
    )
      return unchanged("conflict");
    // A delayed observation or gate on an unexpected run is not a receipt
    // for that run. Report conflict for caller-side cleanup/reconciliation.
    if (
      (command.type === "observe_run" || command.type === "claim_gate") &&
      (!command.ownerAttested ||
        (command.type === "claim_gate" &&
          (!command.executorAttested || attempt.gateId !== command.gateId)) ||
        attempt.runId !== command.runId ||
        attempt.reservationId !== command.reservationId)
    )
      return unchanged("conflict");
    return unchanged("receipt", attempt.id);
  }
  if (
    snapshot.currentAttemptId !== attempt.id ||
    command.expectedRevision !== snapshot.revision
  )
    return unchanged("stale");
  // Legacy/pinned workflows must be drained before a pilot. An unexplained
  // incumbent owner is never silently evicted by this new state machine.
  if (snapshot.legacyStreamId !== null) return unchanged("blocked");
  const update = (patch: Partial<Attempt>, outcome: Outcome) =>
    commit({ ...attempt, ...patch }, outcome);
  const reservationMatches = (id: string) =>
    attempt.reservationId !== null && id === attempt.reservationId;
  const ownerMatches = (input: VerifiedOwner) =>
    reservationMatches(input.reservationId) &&
    input.ownerAttested &&
    boundedId(input.runId) &&
    (attempt.runId === null || attempt.runId === input.runId);
  switch (command.type) {
    case "prepare":
      if (attempt.status !== "pending") return unchanged("blocked");
      if (
        command.row.chatId !== snapshot.scope.chatId ||
        command.row.id !== attempt.userMessageId ||
        command.row.role !== "user" ||
        command.provenance === "queue_or_unknown"
      )
        return unchanged("conflict");
      return update({ status: "prepared", prepared: true }, "prepared");
    case "reserve_dispatch":
      if (attempt.status !== "prepared") return unchanged("reconcile_required");
      if (
        !boundedId(command.reservationId) ||
        (command.protocol.kind === "retained_hook" &&
          (!boundedId(command.protocol.tokenId) ||
            !epochMs(command.protocol.retainUntilMs) ||
            !boundedId(command.protocol.capabilityScopeId) ||
            !boundedId(command.protocol.capabilityEpoch)))
      )
        return unchanged("invalid");
      return update(
        {
          status: "dispatching",
          reservationId: command.reservationId,
          protocol: { ...command.protocol },
          dispatchCount: 1,
        },
        "dispatch_reserved",
      );
    case "dispatch_unknown":
      if (!reservationMatches(command.reservationId))
        return unchanged("conflict");
      if (command.dispatchOrdinal !== attempt.dispatchCount)
        return unchanged("stale");
      if (attempt.status === "dispatch_unknown") {
        // A second, stronger fact from the same dispatch can invalidate
        // recovery without reclassifying an already-bound or running owner.
        if (
          command.reason !== "transport_unknown" &&
          !attempt.hookRecoveryInvalidated
        )
          return update({ hookRecoveryInvalidated: true }, "unknown_recorded");
        return unchanged("reconcile_required");
      }
      if (attempt.status !== "dispatching")
        return unchanged("reconcile_required");
      return update(
        {
          status: "dispatch_unknown",
          hookRecoveryInvalidated:
            attempt.hookRecoveryInvalidated ||
            command.reason !== "transport_unknown",
        },
        "unknown_recorded",
      );
    case "recover_hook_dispatch": {
      if (!reservationMatches(command.reservationId))
        return unchanged("conflict");
      if (attempt.status !== "dispatch_unknown" || attempt.runId !== null)
        return unchanged("reconcile_required");
      const protocol = attempt.protocol;
      if (
        protocol?.kind !== "retained_hook" ||
        attempt.dispatchCount !== 1 ||
        attempt.hookRecoveryInvalidated ||
        protocol.capabilityScopeId !== command.capabilityScopeId ||
        protocol.capabilityEpoch !== command.capabilityEpoch ||
        protocol.tokenId !== command.tokenId ||
        !command.capabilityAttested ||
        !command.noEarlyReleaseAttested ||
        !epochMs(command.capabilityValidUntilMs) ||
        command.latestPossibleAdmissionAtMs >= command.capabilityValidUntilMs ||
        !epochMs(command.nowMs) ||
        !epochMs(command.latestPossibleAdmissionAtMs) ||
        command.nowMs > command.latestPossibleAdmissionAtMs ||
        command.latestPossibleAdmissionAtMs >= protocol.retainUntilMs
      )
        return unchanged("reconcile_required");
      return update(
        { status: "dispatching", dispatchCount: attempt.dispatchCount + 1 },
        "hook_recovery_reserved",
      );
    }
    case "observe_run":
      if (!ownerMatches(command)) return unchanged("conflict");
      if (attempt.runId === command.runId)
        return unchanged("receipt", attempt.id);
      if (attempt.status === "cancel_requested")
        return update({ runId: command.runId }, "cancel_requested");
      if (
        attempt.status !== "dispatching" &&
        attempt.status !== "dispatch_unknown"
      )
        return unchanged("blocked");
      return update(
        { runId: command.runId, status: "run_bound" },
        "run_observed",
      );
    case "claim_gate":
      if (
        !ownerMatches(command) ||
        !command.executorAttested ||
        !boundedId(command.gateId)
      )
        return unchanged("conflict");
      if (attempt.status === "cancel_requested") return unchanged("blocked");
      if (attempt.status === "running")
        return unchanged(
          attempt.gateId === command.gateId ? "gate_replayed" : "conflict",
        );
      if (
        !attempt.prepared ||
        (attempt.status !== "dispatching" &&
          attempt.status !== "dispatch_unknown" &&
          attempt.status !== "run_bound")
      )
        return unchanged("blocked");
      // Self-registration can precede the start() response. Merely observing
      // the returned run does not authorize effects. This is the one new
      // durable startup gate result; replay is not another effect permit.
      return update(
        { runId: command.runId, gateId: command.gateId, status: "running" },
        "gate_claimed",
      );
    case "stop":
      if (attempt.status === "pending" || attempt.status === "prepared")
        return update({ status: "cancelled" }, "cancelled");
      if (attempt.status === "cancel_requested")
        return unchanged("cancel_requested", attempt.id);
      return update({ status: "cancel_requested" }, "cancel_requested");
    case "fail_before_dispatch":
      if (attempt.status !== "pending" && attempt.status !== "prepared")
        return unchanged("reconcile_required");
      return update({ status: "failed" }, "terminal");
    case "terminal":
      if (
        !ownerMatches(command) ||
        !command.terminalAttested ||
        attempt.runId !== command.runId
      )
        return unchanged("conflict");
      // A stop request raced completion: report observed completed/failed
      // truthfully instead of inventing successful cancellation.
      return update({ status: command.status }, "terminal");
  }
}
