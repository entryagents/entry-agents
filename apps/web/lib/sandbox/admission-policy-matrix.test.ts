import { describe, expect, test } from "bun:test";
import {
  type AdmissionPhysicalSession,
  type AdmissionQueueRow,
  assessSandboxAdmission,
  isExpiredAdmission,
} from "./admission-policy";

const now = new Date("2026-12-26T12:00:00Z");
const future = new Date(now.getTime() + 60_000);
const past = new Date(now.getTime() - 1);

function queueRow(
  sequence: number,
  overrides: Partial<AdmissionQueueRow> = {},
): AdmissionQueueRow {
  return {
    id: `row-${sequence}`,
    sessionId: `chat-${sequence}`,
    sequence,
    status: "waiting",
    requestedVcpus: 1,
    expiresAt: future,
    ...overrides,
  };
}

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

// These are deterministic synthetic state fixtures against the actual queue
// policy imported above, not 1,200 paid live chat or provider requests.
describe("Entry durable queue: 1200 deterministic capacity scenarios", () => {
  for (const slots of Array.from({ length: 20 }, (_, i) => i + 1)) {
    for (const repeat of [0, 1, 2, 3, 4]) {
      const next = seeded(73 * slots + 1009 * repeat);
      const weights = [1, 2, 4];
      const requestedVcpus = weights[next() % weights.length];
      const physicalSessions: AdmissionPhysicalSession[] = Array.from(
        { length: slots },
        (_, index) => ({
          id: `running-${index}`,
          handle: `boxd:machine-${index}`,
          vcpus: weights[next() % weights.length],
          hasLegacyWriter: false,
        }),
      );
      const used = physicalSessions.reduce((sum, s) => sum + s.vcpus, 0);
      const request = queueRow(10, { requestedVcpus });
      const later = queueRow(20);
      const head = queueRow(1);
      const assess = (
        overrides: Partial<Parameters<typeof assessSandboxAdmission>[0]> = {},
      ) =>
        assessSandboxAdmission({
          now,
          requestId: request.id,
          rows: [request],
          physicalSessions,
          maxVms: slots,
          maxVcpus: used + requestedVcpus,
          ...overrides,
        });
      const prefix = `slots=${slots} seed=${repeat}`;

      test(`${prefix}: full active pool waits without eviction`, () => {
        const result = assess();
        expect(result).toEqual({
          status: "waiting",
          position: 1,
          activeVms: slots,
          activeVcpus: used,
        });
        expect(physicalSessions).toHaveLength(slots);
      });

      test(`${prefix}: a completed workspace frees one slot`, () => {
        const remaining = physicalSessions.slice(1);
        expect(assess({ physicalSessions: remaining })).toEqual({
          status: "admit",
          activeVms: slots - 1,
          activeVcpus: used - physicalSessions[0].vcpus,
        });
      });

      test(`${prefix}: spare VM slot does not override vCPU cap`, () => {
        expect(
          assess({
            maxVms: slots + 1,
            maxVcpus: used + requestedVcpus - 1,
          }),
        ).toEqual({
          status: "waiting",
          position: 1,
          activeVms: slots,
          activeVcpus: used,
        });
      });

      test(`${prefix}: FIFO prevents younger requests jumping a heavy head`, () => {
        expect(
          assess({
            maxVms: slots + 2,
            maxVcpus: used + requestedVcpus,
            rows: [later, request],
            requestId: later.id,
          }),
        ).toEqual({
          status: "waiting",
          position: 2,
          activeVms: slots,
          activeVcpus: used,
        });
      });

      test(`${prefix}: cancellation or removal promotes next waiter`, () => {
        const input = { physicalSessions: physicalSessions.slice(1) };
        expect(assess({ ...input, rows: [request, head] }).status).toBe(
          "waiting",
        );
        expect(assess(input).status).toBe("admit");
      });

      test(`${prefix}: expired head is skipped; expired request cannot reserve`, () => {
        const expired = { ...head, expiresAt: now };
        expect(isExpiredAdmission(expired, now)).toBe(true);
        expect(
          assess({
            physicalSessions: physicalSessions.slice(1),
            rows: [request, expired],
          }).status,
        ).toBe("admit");
        expect(
          assess({ rows: [request, expired], requestId: expired.id }),
        ).toEqual({ status: "expired" });
      });

      test(`${prefix}: deduplicated aliases retain maximum vCPU weight`, () => {
        const alias = {
          ...physicalSessions[0],
          id: "alias",
          vcpus: physicalSessions[0].vcpus + 1,
        };
        const input = {
          physicalSessions: [...physicalSessions, alias],
          maxVms: slots + 1,
          maxVcpus: used + 1 + requestedVcpus,
        };
        expect(assess(input)).toEqual({
          status: "admit",
          activeVms: slots,
          activeVcpus: used + 1,
        });
        expect(
          assess({ ...input, maxVcpus: used + requestedVcpus }).status,
        ).toBe("waiting");
      });

      test(`${prefix}: provider reservation blocks concurrent admission`, () => {
        const reserved = queueRow(1, {
          status: "reserved",
          requestedVcpus: physicalSessions[0].vcpus,
          expiresAt: past,
        });
        const input = {
          rows: [request, reserved],
          physicalSessions: physicalSessions.slice(1),
        };
        expect(isExpiredAdmission(reserved, now)).toBe(false);
        expect(assess(input)).toEqual({
          status: "waiting",
          position: 1,
          activeVms: slots,
          activeVcpus: used,
        });
        expect(assess({ ...input, requestId: reserved.id }).status).toBe(
          "reserved",
        );
      });

      test(`${prefix}: unknown create retains its slot after waiting deadline`, () => {
        const uncertain = queueRow(1, {
          status: "uncertain",
          requestedVcpus: physicalSessions[0].vcpus,
          expiresAt: past,
        });
        const input = {
          physicalSessions: physicalSessions.slice(1),
          rows: [request, uncertain],
        };
        expect(isExpiredAdmission(uncertain, now)).toBe(false);
        expect(assess(input)).toEqual({
          status: "waiting",
          position: 1,
          activeVms: slots,
          activeVcpus: used,
        });
        expect(assess({ ...input, requestId: uncertain.id }).status).toBe(
          "uncertain",
        );
      });

      test(`${prefix}: legacy in-flight workspace still consumes capacity`, () => {
        const writer = {
          ...physicalSessions[0],
          handle: null,
          hasLegacyWriter: true,
        };
        expect(
          assess({ physicalSessions: [writer, ...physicalSessions.slice(1)] }),
        ).toEqual({
          status: "waiting",
          position: 1,
          activeVms: slots,
          activeVcpus: used,
        });
      });

      test(`${prefix}: entitlement downgrade refuses oversized requests`, () => {
        expect(
          assess({
            rows: [{ ...request, requestedVcpus: used + requestedVcpus + 1 }],
          }),
        ).toEqual({
          status: "impossible",
          activeVms: slots,
          activeVcpus: used,
        });
        expect(assess({ maxVms: 0 }).status).toBe("impossible");
      });

      test(`${prefix}: retries do not mutate durable snapshots or change order`, () => {
        const rows = Object.freeze([
          Object.freeze(later),
          Object.freeze(request),
          Object.freeze(head),
        ]);
        const physical = Object.freeze(
          physicalSessions.map((s) => Object.freeze(s)),
        );
        const before = assess({ rows, physicalSessions: physical });
        expect(assess({ rows, physicalSessions: physical })).toEqual(before);
        expect(rows.map((row) => row.id)).toEqual([
          later.id,
          request.id,
          head.id,
        ]);
        expect(before).toMatchObject({ status: "waiting", position: 2 });
      });
    }
  }
});
