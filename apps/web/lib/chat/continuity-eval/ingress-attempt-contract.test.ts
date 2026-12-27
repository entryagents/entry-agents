import { describe, expect, test } from "bun:test";
import {
  type Command,
  type Snapshot,
  type Scope,
  type Attempt,
  type Outcome,
  evaluateIngress,
} from "./ingress-attempt-contract";

const scope: Scope = {
  tenantId: "tenant",
  sessionId: "session",
  chatId: "chat",
  ownershipEpoch: "epoch-1",
};
const initial: Snapshot = {
  scope,
  revision: 0,
  eligibleInteractive: true,
  legacyStreamId: null,
  currentAttemptId: null,
  attempts: [],
};
const admission = {
  type: "admit",
  attemptId: "attempt-1",
  commandId: "command-1",
  userMessageId: "message-1",
  payloadHash: "a".repeat(64),
  mode: "new",
} as const;
const target = { attemptId: "attempt-1" };
const reserved = { ...target, reservationId: "reservation-1" };
const owner = { ...reserved, runId: "wrun_1", ownerAttested: true };
const prep = {
  ...target,
  type: "prepare",
  row: { chatId: scope.chatId, id: admission.userMessageId, role: "user" },
  provenance: "direct",
} as const;
const reserve = {
  ...reserved,
  type: "reserve_dispatch",
  protocol: { kind: "unverified" },
} as const;
const hookReserve = {
  ...reserve,
  protocol: {
    kind: "retained_hook",
    tokenId: "opaque-token-id",
    retainUntilMs: 1000,
    capabilityScopeId: "world-region-deployment",
    capabilityEpoch: "capability-version",
  },
} as const;
const unknown = {
  ...reserved,
  type: "dispatch_unknown",
  dispatchOrdinal: 1,
  reason: "transport_unknown",
} as const;
const observe = { ...owner, type: "observe_run" } as const;
const gate = {
  ...owner,
  type: "claim_gate",
  gateId: "gate-1",
  executorAttested: true,
} as const;
const stop = { ...target, type: "stop" } as const;
const cancelled = {
  ...owner,
  type: "terminal",
  terminalAttested: true,
  status: "cancelled",
} as const;
const hookRecovery = {
  ...reserved,
  type: "recover_hook_dispatch",
  tokenId: "opaque-token-id",
  nowMs: 100,
  latestPossibleAdmissionAtMs: 900,
  capabilityAttested: true,
  capabilityScopeId: "world-region-deployment",
  capabilityEpoch: "capability-version",
  capabilityValidUntilMs: 950,
  noEarlyReleaseAttested: true,
} as const;

// Omit is not distributive over unions; retain the discriminated inputs.
type Action = Command extends infer C
  ? C extends Command
    ? Omit<C, "scope" | "expectedRevision">
    : never
  : never;

function apply(
  snapshot: Snapshot,
  action: Action,
  overrides: Partial<Pick<Command, "scope" | "expectedRevision">> = {},
) {
  return evaluateIngress(snapshot, {
    ...action,
    scope: snapshot.scope,
    expectedRevision: snapshot.revision,
    ...overrides,
  } as Command);
}
function next(snapshot: Snapshot, action: Action, outcome: Outcome): Snapshot {
  const result = apply(snapshot, action);
  expect(result.outcome).toBe(outcome);
  expect(result.snapshot.revision).toBe(snapshot.revision + 1);
  return result.snapshot;
}
function unchanged(
  snapshot: Snapshot,
  action: Action,
  outcome: Outcome,
  overrides: Partial<Pick<Command, "scope" | "expectedRevision">> = {},
) {
  const result = apply(snapshot, action, overrides);
  expect(result.outcome).toBe(outcome);
  expect(result.snapshot).toBe(snapshot);
  return result;
}
function accepted() {
  return next(initial, admission, "accepted");
}
function prepared() {
  return next(accepted(), prep, "prepared");
}
function dispatched(hook = false) {
  return next(prepared(), hook ? hookReserve : reserve, "dispatch_reserved");
}
function current(snapshot: Snapshot): Attempt {
  const a = snapshot.attempts.find(
    (row) => row.id === snapshot.currentAttemptId,
  );
  if (!a) throw new Error("No current fixture attempt");
  return a;
}

describe("offline ingress attempt/CAS contract", () => {
  test("lost admission ack returns the original identity, conflicts on changed semantics", () => {
    const one = accepted();
    expect(
      unchanged(
        one,
        { ...admission, attemptId: "new-proposed-attempt" },
        "receipt",
        { expectedRevision: 0 },
      ).attemptId,
    ).toBe("attempt-1");
    unchanged(one, { ...admission, payloadHash: "b".repeat(64) }, "conflict");
    unchanged(
      one,
      { ...admission, userMessageId: "other-message" },
      "conflict",
    );
    unchanged(one, { ...admission, mode: "regenerate" }, "conflict");
    unchanged(one, admission, "not_found", {
      scope: { ...scope, tenantId: "other" },
    });
    unchanged(
      one,
      { ...admission, commandId: "command-2", attemptId: "attempt-2" },
      "blocked",
    );
    unchanged(
      initial,
      { ...admission, attemptId: admission.commandId },
      "invalid",
    );
    unchanged(
      initial,
      { ...admission, userMessageId: "x".repeat(257) },
      "invalid",
    );
    unchanged(initial, { ...admission, payloadHash: "raw prompt" }, "invalid");
    unchanged(initial, admission, "stale", { expectedRevision: 1 });
    // Missing current pointer cannot erase a still-unresolved prior attempt.
    unchanged(
      { ...one, currentAttemptId: null },
      { ...admission, attemptId: "other-attempt", commandId: "other-command" },
      "blocked",
    );

    unchanged({ ...initial, eligibleInteractive: false }, admission, "blocked");
    unchanged({ ...initial, legacyStreamId: "legacy" }, admission, "blocked");
  });

  test("materialization proof is explicit; old saved row is preparation, not first-fact inference", () => {
    const one = accepted();
    unchanged(
      one,
      { ...prep, row: { ...prep.row, role: "assistant" } },
      "conflict",
    );
    unchanged(one, { ...prep, row: { ...prep.row, id: "wrong" } }, "conflict");
    unchanged(
      one,
      { ...prep, row: { ...prep.row, chatId: "wrong" } },
      "conflict",
    );
    unchanged(one, { ...prep, provenance: "queue_or_unknown" }, "conflict");
    const two = next(one, { ...prep, provenance: "existing" }, "prepared");
    expect(current(two).prepared).toBe(true);
    unchanged(two, prep, "blocked");
  });

  test("stop before dispatch never authorizes dispatch or a late first effect", () => {
    for (const snapshot of [accepted(), prepared()]) {
      const stopped = next(snapshot, stop, "cancelled");
      expect(stopped.currentAttemptId).toBeNull();
      expect(stopped.attempts[0]?.prepared).toBe(current(snapshot).prepared);
      unchanged(stopped, reserve, "receipt");
      unchanged(stopped, gate, "conflict");
      unchanged(stopped, observe, "conflict");
      unchanged(stopped, stop, "receipt");
    }
    const fail = next(
      prepared(),
      { ...target, type: "fail_before_dispatch" },
      "terminal",
    );
    expect(fail.attempts[0]?.status).toBe("failed");
    unchanged(fail, reserve, "receipt");
  });

  test("crash before/after external start without proven hook capability remains quarantined", () => {
    const uncertain = next(dispatched(), unknown, "unknown_recorded");
    expect(current(uncertain).dispatchCount).toBe(1);
    unchanged(uncertain, reserve, "reconcile_required");
    unchanged(uncertain, hookRecovery, "reconcile_required");
    unchanged(
      uncertain,
      { ...target, type: "fail_before_dispatch" },
      "reconcile_required",
    );
    unchanged(
      uncertain,
      { ...admission, commandId: "next", attemptId: "attempt-next" },
      "blocked",
    );
    unchanged(uncertain, { ...observe, ownerAttested: false }, "conflict");
    const stopping = next(uncertain, stop, "cancel_requested");
    unchanged(stopping, hookRecovery, "reconcile_required");
    unchanged(stopping, gate, "blocked");
    unchanged(stopping, cancelled, "conflict");
    expect(current(stopping).runId).toBeNull();
    const bound = next(stopping, observe, "cancel_requested");
    unchanged(bound, gate, "blocked");
    const final = next(bound, cancelled, "terminal");
    expect(final.attempts[0]?.status).toBe("cancelled");
    expect(final.currentAttemptId).toBeNull();
  });

  test("exact self-claim can precede start acknowledgement; replay not second startup authorization", () => {
    const dispatch = dispatched();
    const running = next(dispatch, gate, "gate_claimed");
    expect(current(running).runId).toBe(owner.runId);
    expect(current(running).gateId).toBe(gate.gateId);
    unchanged(running, observe, "receipt");
    unchanged(running, gate, "gate_replayed");
    unchanged(running, { ...gate, gateId: "other-invocation" }, "conflict");
    unchanged(running, { ...gate, executorAttested: false }, "conflict");
    unchanged(running, { ...gate, runId: "wrong-run" }, "conflict");
    unchanged(running, { ...observe, runId: "wrong-run" }, "conflict");
    unchanged(running, { ...gate, reservationId: "other" }, "conflict");
    unchanged(running, gate, "stale", { expectedRevision: dispatch.revision });
    const stopping = next(running, stop, "cancel_requested");
    unchanged(stopping, gate, "blocked");
    unchanged(stopping, { ...cancelled, terminalAttested: false }, "conflict");
    unchanged(stopping, { ...cancelled, runId: "wrong-run" }, "conflict");
    // A completed run might win the cancellation race; do not lie that it
    // was cancelled or make the already issued startup gate replayable.
    const completed = next(
      stopping,
      { ...cancelled, status: "completed" },
      "terminal",
    );
    expect(completed.attempts[0]?.status).toBe("completed");
    unchanged(completed, cancelled, "conflict");
    unchanged(completed, gate, "receipt");
  });

  test("retained hook recovery only with all attested guards and same token, never after deadline", () => {
    const uncertain = next(dispatched(true), unknown, "unknown_recorded");
    for (const change of [
      { tokenId: "other" },
      { capabilityAttested: false },
      { capabilityScopeId: "stale-deployment" },
      { capabilityEpoch: "capability-changed" },
      { capabilityValidUntilMs: 900 },
      { capabilityValidUntilMs: 99 },
      { noEarlyReleaseAttested: false },
      { latestPossibleAdmissionAtMs: 1000 },
      { nowMs: 1000 },
      { nowMs: -1 },
      { latestPossibleAdmissionAtMs: Number.POSITIVE_INFINITY },
    ])
      unchanged(
        uncertain,
        { ...hookRecovery, ...change },
        "reconcile_required",
      );
    for (const reason of [
      "world_contract_failure",
      "capability_changed",
    ] as const) {
      const invalidated = next(
        dispatched(true),
        { ...unknown, reason },
        "unknown_recorded",
      );
      expect(current(invalidated).hookRecoveryInvalidated).toBe(true);
      unchanged(invalidated, hookRecovery, "reconcile_required");
    }
    // A later stronger contract-error fact on this same unresolved
    // dispatch invalidates the initially recorded transport ambiguity.
    const stronger = next(
      uncertain,
      { ...unknown, reason: "world_contract_failure" },
      "unknown_recorded",
    );
    expect(current(stronger).status).toBe("dispatch_unknown");
    expect(current(stronger).hookRecoveryInvalidated).toBe(true);
    unchanged(stronger, hookRecovery, "reconcile_required");
    unchanged(
      stronger,
      { ...unknown, reason: "capability_changed" },
      "reconcile_required",
    );
    const retry = next(uncertain, hookRecovery, "hook_recovery_reserved");
    expect(current(retry).dispatchCount).toBe(2);
    unchanged(retry, hookRecovery, "reconcile_required");
    unchanged(retry, unknown, "stale");
    const retryUnknown = next(
      retry,
      { ...unknown, dispatchOrdinal: 2 },
      "unknown_recorded",
    );
    unchanged(retryUnknown, hookRecovery, "reconcile_required");
    const bound = next(retryUnknown, observe, "run_observed");
    unchanged(bound, hookRecovery, "reconcile_required");
    unchanged(bound, { ...observe, runId: "other" }, "conflict");
    expect(next(bound, gate, "gate_claimed").attempts[0]?.status).toBe(
      "running",
    );
  });

  test("regeneration is a fresh command after terminal, not a replay of original", () => {
    const old = next(
      next(dispatched(), observe, "run_observed"),
      { ...cancelled, status: "failed" },
      "terminal",
    );
    unchanged(
      old,
      { ...admission, attemptId: "attempt-2", commandId: "command-2" },
      "conflict",
    );
    const newAttempt = {
      ...admission,
      attemptId: "attempt-2",
      commandId: "command-2",
      mode: "regenerate" as const,
    };
    const regenerated = next(old, newAttempt, "accepted");
    expect(current(regenerated).userMessageId).toBe(admission.userMessageId);
    expect(current(regenerated).reservationId).toBeNull();
    unchanged(regenerated, stop, "receipt");
    unchanged(regenerated, gate, "conflict");
    unchanged(regenerated, admission, "receipt", { expectedRevision: 0 });
    unchanged(
      regenerated,
      { ...newAttempt, payloadHash: "b".repeat(64) },
      "conflict",
    );
    unchanged(regenerated, { ...stop, attemptId: "attempt-2" }, "not_found", {
      scope: { ...scope, ownershipEpoch: "old" },
    });
    const transferred = {
      ...regenerated,
      scope: { ...scope, ownershipEpoch: "new" },
    };
    unchanged(transferred, { ...stop, attemptId: "attempt-2" }, "not_found");
    unchanged(transferred, admission, "not_found");
  });

  test("revoked admission entitlement blocks new work, not authorized exact Stop or settlement", () => {
    const downgrade = (snapshot: Snapshot): Snapshot => ({
      ...snapshot,
      eligibleInteractive: false,
      revision: snapshot.revision + 1,
    });
    const pending = downgrade(accepted());
    unchanged(pending, admission, "blocked");
    unchanged(pending, prep, "blocked");
    unchanged(pending, reserve, "blocked");
    unchanged(pending, stop, "not_found", {
      scope: { ...scope, tenantId: "wrong" },
    });
    unchanged(pending, stop, "stale", {
      expectedRevision: pending.revision - 1,
    });
    const cancelledPending = next(pending, stop, "cancelled");
    expect(cancelledPending.attempts[0]?.status).toBe("cancelled");
    expect(cancelledPending.currentAttemptId).toBeNull();
    const failedPending = next(
      pending,
      { ...target, type: "fail_before_dispatch" },
      "terminal",
    );
    expect(failedPending.attempts[0]?.status).toBe("failed");

    const preparedRevoked = downgrade(prepared());
    unchanged(preparedRevoked, reserve, "blocked");
    unchanged(preparedRevoked, gate, "blocked");
    expect(next(preparedRevoked, stop, "cancelled").attempts[0]?.prepared).toBe(
      true,
    );

    const dispatching = downgrade(dispatched(true));
    unchanged(dispatching, reserve, "blocked");
    unchanged(dispatching, gate, "blocked");
    const uncertain = next(dispatching, unknown, "unknown_recorded");
    unchanged(uncertain, hookRecovery, "blocked");
    unchanged(uncertain, gate, "blocked");
    // Stop wins while start response is unknown. A later exact observation
    // may supply the candidate ID for cancellation, not an effect grant.
    const stopping = next(uncertain, stop, "cancel_requested");
    unchanged(stopping, observe, "not_found", {
      scope: { ...scope, ownershipEpoch: "old" },
    });
    unchanged(stopping, observe, "stale", {
      expectedRevision: stopping.revision - 1,
    });
    unchanged(stopping, { ...observe, ownerAttested: false }, "conflict");
    const boundAfterStop = next(stopping, observe, "cancel_requested");
    unchanged(boundAfterStop, gate, "blocked");
    unchanged(boundAfterStop, { ...cancelled, runId: "other-run" }, "conflict");
    unchanged(boundAfterStop, cancelled, "stale", {
      expectedRevision: boundAfterStop.revision - 1,
    });
    const final = next(boundAfterStop, cancelled, "terminal");
    expect(final.attempts[0]?.status).toBe("cancelled");
    expect(final.currentAttemptId).toBeNull();

    // Observation wins first after revocation: still no new gate, Stop
    // remains available, and the real terminal status is not fabricated.
    const boundBeforeStop = next(dispatching, observe, "run_observed");
    unchanged(boundBeforeStop, gate, "blocked");
    unchanged(
      boundBeforeStop,
      { ...unknown, reason: "world_contract_failure" },
      "reconcile_required",
    );
    const lateStop = next(boundBeforeStop, stop, "cancel_requested");
    const actualCompleted = next(
      lateStop,
      { ...cancelled, status: "completed" },
      "terminal",
    );
    expect(actualCompleted.attempts[0]?.status).toBe("completed");

    const running = downgrade(next(dispatched(), gate, "gate_claimed"));
    unchanged(running, gate, "blocked");
    unchanged(running, observe, "receipt");
    unchanged(
      running,
      { ...unknown, reason: "world_contract_failure" },
      "reconcile_required",
    );
    const stopRunning = next(running, stop, "cancel_requested");
    const terminalRunning = next(stopRunning, cancelled, "terminal");
    expect(terminalRunning.attempts[0]?.status).toBe("cancelled");
    unchanged(terminalRunning, cancelled, "receipt");
    unchanged(terminalRunning, gate, "blocked");
    // Completion can also win directly without a Stop operation.
    const completedRunning = next(
      running,
      { ...cancelled, status: "completed" },
      "terminal",
    );
    expect(completedRunning.attempts[0]?.status).toBe("completed");
  });

  test("8192 synthetic first-gate guard combinations: exactly one new authorization", () => {
    const healthy = next(dispatched(), observe, "run_observed");
    let allowed = 0;
    for (let mask = 0; mask < 8192; mask++) {
      const bit = (index: number) => (mask & (1 << index)) !== 0;
      const attempt = current(healthy);
      const altered: Attempt = {
        ...attempt,
        status: bit(0) ? "cancel_requested" : "run_bound",
        prepared: !bit(1),
        scope: bit(2) ? { ...scope, ownershipEpoch: "old" } : scope,
      };
      const snapshot: Snapshot = {
        ...healthy,
        attempts: [altered],
        currentAttemptId: bit(3) ? null : attempt.id,
        eligibleInteractive: !bit(4),
        legacyStreamId: bit(5) ? "legacy" : null,
      };
      const action = {
        ...gate,
        reservationId: bit(6) ? "wrong" : gate.reservationId,
        runId: bit(7) ? "wrong" : gate.runId,
        ownerAttested: !bit(8),
        gateId: bit(9) ? "" : gate.gateId,
        executorAttested: !bit(12),
      };
      const result = apply(snapshot, action, {
        scope: bit(10) ? { ...scope, tenantId: "wrong" } : scope,
        expectedRevision: bit(11) ? snapshot.revision - 1 : snapshot.revision,
      });
      if (mask === 0) {
        expect(result.outcome).toBe("gate_claimed");
        expect(result.snapshot.revision).toBe(snapshot.revision + 1);
      } else {
        expect(result.outcome).not.toBe("gate_claimed");
        expect(result.snapshot).toBe(snapshot);
      }
      if (result.outcome === "gate_claimed") allowed++;
    }
    expect(allowed).toBe(1);
  });

  test("1024 synthetic retained-hook recovery guard combinations: exactly one permitted", () => {
    const uncertain = next(dispatched(true), unknown, "unknown_recorded");
    const base = current(uncertain);
    let allowed = 0;
    for (let mask = 0; mask < 1024; mask++) {
      const bit = (n: number) => (mask & (1 << n)) !== 0;
      const snapshot: Snapshot = {
        ...uncertain,
        attempts: [
          {
            ...base,
            status: bit(0) ? "cancel_requested" : "dispatch_unknown",
            runId: bit(1) ? "bound-run" : null,
            protocol: bit(2) ? { kind: "unverified" } : base.protocol,
          },
        ],
        currentAttemptId: bit(3) ? null : base.id,
      };
      const result = apply(
        snapshot,
        {
          ...hookRecovery,
          tokenId: bit(4) ? "different-token" : hookRecovery.tokenId,
          capabilityAttested: !bit(5),
          noEarlyReleaseAttested: !bit(6),
          latestPossibleAdmissionAtMs: bit(7) ? 1000 : 900,
        },
        {
          expectedRevision: bit(8) ? snapshot.revision - 1 : snapshot.revision,
          scope: bit(9) ? { ...scope, sessionId: "wrong" } : scope,
        },
      );
      if (mask === 0) {
        expect(result.outcome).toBe("hook_recovery_reserved");
        expect(current(result.snapshot).dispatchCount).toBe(2);
      } else {
        expect(result.outcome).not.toBe("hook_recovery_reserved");
        expect(result.snapshot).toBe(snapshot);
      }
      if (result.outcome === "hook_recovery_reserved") allowed++;
    }
    expect(allowed).toBe(1);
  });

  test("2048 deterministic synthetic crash-window histories, no second unverified dispatch or cancelled startup gate", () => {
    for (let mask = 0; mask < 2048; mask++) {
      const bit = (index: number) => (mask & (1 << index)) !== 0;
      let snapshot = initial;
      let reservations = 0;
      let gates = 0;
      const act = (
        action: Action,
        overrides: Partial<Pick<Command, "scope" | "expectedRevision">> = {},
      ) => {
        const old = snapshot;
        const result = apply(snapshot, action, overrides);
        snapshot = result.snapshot;
        if (result.outcome === "dispatch_reserved") reservations++;
        if (result.outcome === "gate_claimed") {
          gates++;
          expect(current(old).status).not.toBe("cancel_requested");
        }
        if (snapshot !== old) expect(snapshot.revision).toBe(old.revision + 1);
        else expect(snapshot.revision).toBe(old.revision);
        return result.outcome;
      };
      act(admission);
      if (bit(0)) act(admission, { expectedRevision: 0 }); // lost response
      if (bit(1)) act(stop); // before row preparation
      act(prep);
      if (bit(2)) act(stop); // after row commit
      act(reserve);
      if (bit(3)) act(reserve); // lost reservation acknowledgement
      if (bit(4)) act(unknown); // crash or transport ambiguity
      if (bit(5)) act(stop); // start in flight, no bound run
      if (bit(6)) act(observe); // handler finishes before worker
      if (bit(7)) act(gate); // worker may beat acknowledgement
      if (bit(8)) act(observe); // duplicate/late handler result
      if (bit(9)) act(stop); // cancellation after possible admission
      if (bit(10)) act(gate, { expectedRevision: snapshot.revision - 1 });
      act(gate);
      act(gate);
      act(reserve);
      act(hookRecovery);
      // Independent schedule oracle: if Stop is earlier than reserve there
      // is no dispatch. If Stop occurs after reserve but before the worker,
      // there is one possible dispatch but no new startup authorization.
      const stoppedBeforeReservation = bit(1) || bit(2);
      expect(reservations).toBe(stoppedBeforeReservation ? 0 : 1);
      const permitted =
        !stoppedBeforeReservation && !bit(5) && (!bit(9) || bit(7));
      expect(gates).toBe(permitted ? 1 : 0);
      expect(snapshot.attempts).toHaveLength(1);
    }
  });
});
