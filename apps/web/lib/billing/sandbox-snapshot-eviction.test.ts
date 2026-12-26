import type { SandboxState } from "@entry-agents/sandbox";
import { describe, expect, test } from "bun:test";
import {
  BUILDER_SNAPSHOT_RETENTION_DAYS,
  BUILDER_SNAPSHOT_RETENTION_MS,
  getSandboxPlanPolicy,
  isSnapshotRestorable,
  resolveFreeTierSandboxReuse,
  planSandboxAdmission,
  type SessionSandboxCandidate,
} from "./sandbox-limits";
import {
  ACTIVE_RUN_STALE_MS,
  evaluateTurnConcurrency,
  type ActiveChatTurnSnapshot,
} from "./turn-concurrency";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse("2026-12-15T12:00:00Z");

function boxdState(machineId: string): SandboxState {
  return {
    type: "boxd",
    machineId,
    machineName: `entry-${machineId}`,
  } as unknown as SandboxState;
}

describe("100-scenario sandbox snapshot, eviction, reuse & concurrency matrix", () => {
  // =========================================================================
  // Scenarios 1–20: 14-day snapshot retention & restoration eligibility
  // =========================================================================
  const retentionCases: Array<{
    id: number;
    label: string;
    snapshotUrl: string | null | undefined;
    ageMs: number | null;
    expected: boolean;
  }> = [
    {
      id: 1,
      label: "brand new snapshot (0ms)",
      snapshotUrl: "snap-1",
      ageMs: 0,
      expected: true,
    },
    {
      id: 2,
      label: "1 second old",
      snapshotUrl: "snap-2",
      ageMs: 1_000,
      expected: true,
    },
    {
      id: 3,
      label: "1 hour old",
      snapshotUrl: "snap-3",
      ageMs: 3_600_000,
      expected: true,
    },
    {
      id: 4,
      label: "1 day old",
      snapshotUrl: "snap-4",
      ageMs: 1 * DAY_MS,
      expected: true,
    },
    {
      id: 5,
      label: "3 days old",
      snapshotUrl: "snap-5",
      ageMs: 3 * DAY_MS,
      expected: true,
    },
    {
      id: 6,
      label: "7 days old",
      snapshotUrl: "snap-6",
      ageMs: 7 * DAY_MS,
      expected: true,
    },
    {
      id: 7,
      label: "10 days old",
      snapshotUrl: "snap-7",
      ageMs: 10 * DAY_MS,
      expected: true,
    },
    {
      id: 8,
      label: "13 days 23h 59m old",
      snapshotUrl: "snap-8",
      ageMs: 14 * DAY_MS - 60_000,
      expected: true,
    },
    {
      id: 9,
      label: "exact 14 days boundary",
      snapshotUrl: "snap-9",
      ageMs: 14 * DAY_MS,
      expected: true,
    },
    {
      id: 10,
      label: "14 days + 1ms (expired)",
      snapshotUrl: "snap-10",
      ageMs: 14 * DAY_MS + 1,
      expected: false,
    },
    {
      id: 11,
      label: "15 days old (expired)",
      snapshotUrl: "snap-11",
      ageMs: 15 * DAY_MS,
      expected: false,
    },
    {
      id: 12,
      label: "21 days old (expired)",
      snapshotUrl: "snap-12",
      ageMs: 21 * DAY_MS,
      expected: false,
    },
    {
      id: 13,
      label: "30 days old (expired)",
      snapshotUrl: "snap-13",
      ageMs: 30 * DAY_MS,
      expected: false,
    },
    {
      id: 14,
      label: "90 days old (expired)",
      snapshotUrl: "snap-14",
      ageMs: 90 * DAY_MS,
      expected: false,
    },
    {
      id: 15,
      label: "null snapshotUrl",
      snapshotUrl: null,
      ageMs: 1_000,
      expected: false,
    },
    {
      id: 16,
      label: "undefined snapshotUrl",
      snapshotUrl: undefined,
      ageMs: 1_000,
      expected: false,
    },
    {
      id: 17,
      label: "empty string snapshotUrl",
      snapshotUrl: "",
      ageMs: 1_000,
      expected: false,
    },
    {
      id: 18,
      label: "whitespace-only snapshotUrl",
      snapshotUrl: "   ",
      ageMs: 1_000,
      expected: false,
    },
    {
      id: 19,
      label: "missing snapshotCreatedAt",
      snapshotUrl: "snap-19",
      ageMs: null,
      expected: false,
    },
    {
      id: 20,
      label: "future timestamp (negative age)",
      snapshotUrl: "snap-20",
      ageMs: -5_000,
      expected: false,
    },
  ];

  for (const tc of retentionCases) {
    test(`Scenario #${tc.id}: snapshot retention — ${tc.label}`, () => {
      expect(BUILDER_SNAPSHOT_RETENTION_DAYS).toBe(14);
      expect(BUILDER_SNAPSHOT_RETENTION_MS).toBe(14 * DAY_MS);
      const createdAt = tc.ageMs === null ? null : new Date(NOW_MS - tc.ageMs);
      expect(isSnapshotRestorable(tc.snapshotUrl, createdAt, NOW_MS)).toBe(
        tc.expected,
      );
    });
  }

  // =========================================================================
  // Scenarios 21–50: Builder & Admin LRU idle sandbox eviction
  // =========================================================================
  for (let i = 0; i < 30; i++) {
    const scenarioId = 21 + i;
    test(`Scenario #${scenarioId}: LRU idle sandbox eviction matrix case ${i + 1}`, () => {
      const maxVms = i < 20 ? 3 : i < 25 ? 1 : 10;
      const totalVms = (i % 6) + 1; // 1..6 VMs
      const busyCount = Math.min(totalVms, i % 4); // 0..3 busy VMs
      const userSessions: SessionSandboxCandidate[] = [];
      const busySessionIds = new Set<string>();

      for (let v = 0; v < totalVms; v++) {
        const sid = `sess_${scenarioId}_${v}`;
        userSessions.push({
          id: sid,
          status: "running",
          sandboxState: boxdState(`m_${scenarioId}_${v}`),
          // Older index = older activity timestamp
          lastActivityAt: new Date(NOW_MS - (totalVms - v) * 60_000),
        });
        if (v < busyCount) {
          busySessionIds.add(sid);
        }
      }

      const decision = planSandboxAdmission({
        currentSessionId: `new_sess_${scenarioId}`,
        requestedProviderType: "boxd",
        maxConcurrentActiveVms: maxVms,
        userSessions,
        busySessionIds,
      });

      const idleCount = totalVms - busyCount;
      const needed = Math.max(0, totalVms - maxVms + 1);
      const expectedAllowed = idleCount >= needed;
      const evictions = decision.evictions;
      expect(decision.allowed).toBe(expectedAllowed);
      // Never lose idle workspaces when they cannot actually make room.
      expect(evictions).toHaveLength(expectedAllowed ? needed : 0);
      // Never evict any busy session
      for (const ev of evictions) {
        for (const sid of ev.sessionIds) {
          expect(busySessionIds.has(sid)).toBe(false);
        }
      }
      // Verify strict LRU ordering
      for (let k = 1; k < evictions.length; k++) {
        expect(evictions[k]!.lastActivityMs).toBeGreaterThanOrEqual(
          evictions[k - 1]!.lastActivityMs,
        );
      }
    });
  }

  // =========================================================================
  // Scenarios 51–80: Plan-tier sandbox reuse & isolation
  // =========================================================================
  const plans = ["free", "plus", "entry", "pro", "max"] as const;
  for (let i = 0; i < 30; i++) {
    const scenarioId = 51 + i;
    const plan = plans[i % plans.length]!;
    const sameProject = i % 2 === 0;
    const hasExistingVm = i % 3 === 0;
    const isAdmin = i >= 25;

    test(`Scenario #${scenarioId}: plan=${plan} admin=${isAdmin} sameProject=${sameProject} existingVm=${hasExistingVm}`, () => {
      const sharedVm = boxdState(`vm_existing_${scenarioId}`);
      const sibling: SessionSandboxCandidate = {
        id: `sibling_${scenarioId}`,
        status: "running",
        sandboxState: sharedVm,
        projectId: sameProject ? "proj_alpha" : "proj_beta",
        lastActivityAt: new Date(NOW_MS - 10_000),
      };
      const current: SessionSandboxCandidate = {
        id: `curr_${scenarioId}`,
        status: "running",
        sandboxState: hasExistingVm ? sharedVm : null,
        projectId: "proj_alpha",
        lastActivityAt: new Date(NOW_MS),
      };

      const res = resolveFreeTierSandboxReuse({
        currentSessionId: current.id,
        currentSandboxState: current.sandboxState,
        currentProjectId: current.projectId,
        requestedProviderType: "boxd",
        userPlan: plan,
        isAdmin,
        userSessions: [sibling, current],
      });

      const policy = getSandboxPlanPolicy(plan, isAdmin);
      if (policy.sharedVm) {
        // Single-VM plans share compatible workspaces only. An unrelated
        // project needs admission for a new VM; no checkout of existing disk.
        expect(res.mode).toBe(
          sameProject
            ? hasExistingVm
              ? "keep-existing"
              : "attach-existing"
            : hasExistingVm
              ? "detach-and-provision-fresh"
              : "provision-first",
        );
      } else if (hasExistingVm && !sameProject) {
        // Upgraded from Free/Plus shared VM across different projects -> detach
        expect(res.mode).toBe("detach-and-provision-fresh");
      } else if (hasExistingVm && sameProject) {
        expect(res.mode).toBe("dedicated");
      } else if (!hasExistingVm && sameProject) {
        // Builder/Admin chats in same project share 1 VM
        expect(res.mode).toBe("attach-existing");
      } else {
        // Builder/Admin chat in different project gets dedicated VM
        expect(res.mode).toBe("dedicated");
      }
    });
  }

  // =========================================================================
  // Scenarios 81–100: Concurrent chat admission across Free, Plus, Builder, Admin
  // =========================================================================
  for (let i = 0; i < 20; i++) {
    const scenarioId = 81 + i;
    test(`Scenario #${scenarioId}: concurrent chat admission case ${i + 1}`, () => {
      const plan =
        i < 5 ? "free" : i < 10 ? "plus" : i < 18 ? "entry" : "entry";
      const isAdmin = i >= 18;
      const activeRunCount = (i % 7) + 1; // 1..7 active runs
      const sameProject = i % 2 === 0;
      const stale = i === 17;

      const activeRuns: ActiveChatTurnSnapshot[] = [];
      for (let r = 0; r < activeRunCount; r++) {
        activeRuns.push({
          chatId: `chat_${scenarioId}_${r}`,
          sessionId: `sess_${scenarioId}_${r}`,
          workflowRunId: `run_${scenarioId}_${r}`,
          status: "streaming",
          runStatusUpdatedAt: new Date(
            NOW_MS - (stale ? ACTIVE_RUN_STALE_MS + 60_000 : 10_000),
          ),
          projectId: sameProject ? "proj_shared" : `proj_${r}`,
          sandboxState: boxdState(sameProject ? "vm_shared" : `vm_${r}`),
        });
      }

      const decision = evaluateTurnConcurrency({
        planId: plan,
        isAdmin,
        targetChatId: `target_chat_${scenarioId}`,
        targetSession: {
          id: `target_sess_${scenarioId}`,
          projectId: sameProject ? "proj_shared" : "proj_new",
          sandboxState: sameProject ? boxdState("vm_shared") : null,
        },
        activeRuns,
        nowMs: NOW_MS,
      });

      const policy = getSandboxPlanPolicy(plan, isAdmin);
      const maxPerSandbox = isAdmin ? 12 : 6;

      if (stale) {
        expect(decision.allowed).toBe(true);
      } else if (policy.sharedVm || sameProject) {
        if (activeRunCount >= maxPerSandbox) {
          expect(decision.allowed).toBe(false);
          if (!decision.allowed) {
            expect(decision.code).toBe("PER_SANDBOX_CONCURRENCY_REACHED");
          }
        } else {
          expect(decision.allowed).toBe(true);
        }
      } else {
        if (activeRunCount >= policy.maxConcurrentActiveVms) {
          expect(decision.allowed).toBe(false);
          if (!decision.allowed) {
            expect(decision.code).toBe("SANDBOX_LIMIT_REACHED");
            expect(decision.reason).toContain("Concurrent chat limit reached");
          }
        } else {
          expect(decision.allowed).toBe(true);
        }
      }
    });
  }
});
