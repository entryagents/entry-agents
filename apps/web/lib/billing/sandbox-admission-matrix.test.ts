import { describe, expect, test } from "bun:test";
import {
  getSandboxAdmissionBusySessionIds,
  planSandboxAdmission,
  type SessionSandboxCandidate,
} from "./sandbox-limits";

// Deterministically exercise real Entry policy with distinct realistic states.
// No provider, model, or production database is contacted.
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function weight(next: () => number): number {
  return [1, 2, 4][next() % 3];
}

describe("Entry admission: 1200 deterministic workspace states", () => {
  for (const slots of Array.from({ length: 20 }, (_, i) => i + 1)) {
    for (const repeat of [0, 1, 2, 3, 4]) {
      const next = seeded(slots * 1009 + repeat * 7919);
      const requestedVcpus = weight(next);
      const sessions = Array.from({ length: slots }, (_, index) => ({
        id: `session-${index}`,
        status: "active",
        sandboxState: {
          type: "boxd" as const,
          machineId: `vm-${index}`,
        },
        vcpus: weight(next),
        lastActivityAt: new Date(next()),
      }));
      const used = sessions.reduce((sum, session) => sum + session.vcpus, 0);
      const busyRows = sessions.map((session, index) => ({
        sessionId: session.id,
        status: ["running", "sleeping", "queued", "resuming"][index % 4],
      }));
      const busy = getSandboxAdmissionBusySessionIds(busyRows);
      const run = (
        overrides: Partial<Parameters<typeof planSandboxAdmission>[0]> = {},
      ) =>
        planSandboxAdmission({
          currentSessionId: "new-session",
          requestedProviderType: "boxd",
          userSessions: sessions,
          maxConcurrentActiveVms: slots,
          maxConcurrentVcpus: used + requestedVcpus,
          requestedVcpus,
          busySessionIds: busy,
          ...overrides,
        });
      const prefix = `slots=${slots} seed=${repeat}`;
      test(`${prefix}: full running pool does not evict work`, () => {
        expect(run()).toEqual({ allowed: false, evictions: [] });
      });
      test(`${prefix}: last available VM is admitted without evictions`, () => {
        expect(run({ userSessions: sessions.slice(1) })).toEqual({
          allowed: true,
          evictions: [],
        });
      });
      test(`${prefix}: vCPU saturation cannot reclaim running work`, () => {
        expect(
          run({
            maxConcurrentActiveVms: slots + 1,
            maxConcurrentVcpus: used + requestedVcpus - 1,
          }),
        ).toEqual({ allowed: false, evictions: [] });
      });
      test(`${prefix}: idle VM may be reclaimed after active turns finish`, () => {
        const idle = sessions[0];
        const onlyOtherBusy = new Set(sessions.slice(1).map((s) => s.id));
        const result = run({ busySessionIds: onlyOtherBusy });
        expect(result.allowed).toBe(true);
        expect(result.evictions.map((vm) => vm.handle)).toEqual([
          `boxd:${idle.sandboxState.machineId}`,
        ]);
      });
      test(`${prefix}: shared active aliases protect idle looking machine`, () => {
        const alias = {
          ...sessions[0],
          id: "active-archived-alias",
          status: "archived",
          lastActivityAt: new Date(0),
        };
        const aliasBusy = new Set([
          ...sessions.slice(1).map((s) => s.id),
          alias.id,
        ]);
        expect(
          run({
            userSessions: [...sessions, alias],
            busySessionIds: aliasBusy,
          }),
        ).toEqual({ allowed: false, evictions: [] });
      });
      test(`${prefix}: aliases count once at the heaviest persisted weight`, () => {
        const extraWeight = sessions[0].vcpus + 1;
        const alias = { ...sessions[0], id: "alias", vcpus: extraWeight };
        const input = {
          userSessions: [...sessions, alias],
          maxConcurrentActiveVms: slots + 1,
          maxConcurrentVcpus: used + 1 + requestedVcpus,
        };
        expect(run(input)).toEqual({ allowed: true, evictions: [] });
        expect(
          run({
            ...input,
            maxConcurrentVcpus: used + requestedVcpus,
          }),
        ).toEqual({ allowed: false, evictions: [] });
      });
      test(`${prefix}: stale stream pointer still protects a live workspace`, () => {
        const stale = getSandboxAdmissionBusySessionIds([
          ...busyRows.slice(1),
          {
            sessionId: sessions[0].id,
            status: "idle",
            activeStreamId: "durable-stream",
          },
        ]);
        expect(run({ busySessionIds: stale })).toEqual({
          allowed: false,
          evictions: [],
        });
      });
      test(`${prefix}: recovery writer blocks reclaim without active stream`, () => {
        const recovery = {
          ...sessions[0],
          lifecycleState: ["restoring", "hibernating", "migrating"][repeat % 3],
        };
        expect(
          run({
            userSessions: [recovery, ...sessions.slice(1)],
            busySessionIds: new Set(sessions.slice(1).map((s) => s.id)),
          }),
        ).toEqual({ allowed: false, evictions: [] });
      });
      test(`${prefix}: in-flight creation without a handle reserves capacity`, () => {
        const pending: SessionSandboxCandidate = {
          ...sessions[0],
          sandboxState: null,
          sandboxProvisioningRunId: "provider-create-in-flight",
        };
        expect(run({ userSessions: [pending, ...sessions.slice(1)] })).toEqual({
          allowed: false,
          evictions: [],
        });
      });
      test(`${prefix}: attached current handle is not double counted`, () => {
        expect(run({ currentSandboxState: sessions[0].sandboxState })).toEqual({
          allowed: true,
          evictions: [],
        });
      });
      test(`${prefix}: quota downgrade refuses new work without evicting active sessions`, () => {
        expect(run({ maxConcurrentActiveVms: slots - 1 })).toEqual({
          allowed: false,
          evictions: [],
        });
      });
      test(`${prefix}: impossible heavy request never partially evicts idle work`, () => {
        expect(
          run({
            busySessionIds: new Set(),
            maxConcurrentVcpus: requestedVcpus - 1 || 1,
            requestedVcpus: requestedVcpus + 1,
          }),
        ).toEqual({ allowed: false, evictions: [] });
      });
    }
  }
});
