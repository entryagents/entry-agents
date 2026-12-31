import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import type { BoxdLifecycleClaimScope } from "../db/sessions";
import * as realSandbox from "@entry-agents/sandbox";
import type { VerifiedDeleteScope } from "../../../../packages/sandbox/boxd/delete-receipt";
import * as schema from "../db/schema";

const raw = process.env.SHARED_TERMINAL_LIFECYCLE_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
test.skipIf(!(port > 0 && port <= 65535))(
  "shared terminal cleanup scheduling uses exact idle group and one durable start",
  async () => {
    const name = "shared_terminal_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      connect_timeout: 3,
      max: 12,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const client = postgres({ ...opts, database: name, onnotice: () => {} });
    const old = {
      gate: process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE,
      canary: process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID,
    };
    let created = false;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const dir = join(import.meta.dirname, "../db/migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (await readFile(join(dir, file), "utf8")).split(
          "--> statement-breakpoint",
        )) {
          if (stmt.trim()) await client.unsafe(stmt);
        }
      }
      await client`insert into users(id,username,plan) values ('owner','fixture','sprint_monthly'),('other','fixture2','free')`;
      const state = {
        type: "boxd",
        machineId: "fixture-vm",
        machineName: "fixture-vm",
      };
      await client`insert into sessions(id,user_id,title,status,sandbox_state,lifecycle_state,lifecycle_version,lifecycle_run_id,hibernate_after)
        values ('one','owner','fixture','completed','{"type":"boxd","machineId":"fixture-vm","machineName":"fixture-vm"}'::jsonb,'active',3,'lifecycle-boxd-v2:old1',now()+interval '19 minutes'),
          ('two','owner','fixture','completed','{"type":"boxd","machineId":"fixture-vm","machineName":"fixture-vm"}'::jsonb,'active',4,'lifecycle-boxd-v2:old2',now()+interval '19 minutes')`;
      await client`update sessions set last_activity_at=now()-interval '1 minute'`;
      await client`insert into chats(id,session_id,title,status,last_settled_stream_id,run_status_updated_at) values
        ('c1','one','fixture','completed','r1',now()),('c2','two','fixture','failed','r2',now()),('c3','two','fixture','cancelled','r3',now())`;
      await client`insert into automations(id,user_id,name,prompt,schedule_type,schedule_config) values ('auto','owner','fixture','fixture','daily','{}')`;
      const db = drizzle(client, { schema });
      mock.module("server-only", () => ({}));
      mock.module("@/lib/db/client", () => ({ db }));
      mock.module("@/lib/db/sessions", () => ({
        claimSessionLifecycleRunId: async () => false,
        clearSessionLifecycleRunIdIfOwned: async () => false,
        getSessionById: async (id: string) =>
          (
            await db
              .select()
              .from(schema.sessions)
              .where(eq(schema.sessions.id, id))
          )[0],
      }));
      let failStart: "unknown" | "refused" | null = null;
      let providerConnects = 0;
      let providerDeletes = 0;
      let onArchive: (() => Promise<unknown>) | undefined;
      const providerScope = Object.fromEntries(
        ["endpoint", "account", "zone", "org", "machine", "owner", "name"].map(
          (key) => [key, "a".repeat(64)],
        ),
      ) as VerifiedDeleteScope;
      mock.module("@entry-agents/sandbox", () => ({
        ...realSandbox,
        connectSandbox: async () => {
          providerConnects++;
          return {};
        },
        prepareVerifiedExistingBoxdDeletion: async () => ({
          scope: providerScope,
          deleteAndConfirm: async () => {
            providerDeletes++;
          },
        }),
      }));
      mock.module("./r2-sandbox-io", () => ({
        saveVerifiedSandboxWorkspaceToR2: async () => {
          await onArchive?.();
          return { snapshotUrl: "r2:fixture/archive", bytes: 42 };
        },
        verifyPreviousMachineArchive: async () => false,
      }));
      const starts: unknown[][] = [];
      mock.module("workflow/api", () => ({
        getHookByToken: async () => {
          throw new Error("fixture unconfirmed start");
        },
      }));
      mock.module("@/lib/release-admission/start", () => ({
        startSandboxLifecycle: async (...args: unknown[]) => {
          starts.push(args);
          if (failStart)
            throw new Error(
              failStart === "refused"
                ? "fixture rejected start"
                : "fixture unknown start acknowledgement",
            );
          return { runId: "fixture-workflow" };
        },
      }));
      mock.module("@/app/workflows/sandbox-lifecycle", () => ({
        sandboxLifecycleWorkflow: "fixture-lifecycle",
      }));
      mock.module("./lifecycle", () => ({
        evaluateSandboxLifecycle: async () => {
          throw new Error("forbidden inline cleanup");
        },
        getLifecycleDueAtMs: () => Date.now() + 60_000,
      }));
      const {
        claimSharedTerminalLifecycleCandidate: claim,
        captureSharedTerminalBeforeSettlement: capture,
        createSharedTerminalLifecycleRunId: runId,
        isSharedTerminalLifecycleCandidateCurrent: current,
      } = await import("./shared-terminal-lifecycle");
      const { runKickSharedTerminalLifecycleWorkflow: kick } =
        await import("./lifecycle-kick");
      const eventOne = {
        sessionId: "one",
        userId: "owner",
        machineId: state.machineId,
        chatId: "c1",
        workflowRunId: "r1",
        lifecycleVersion: 3,
      };
      const eventTwo = {
        ...eventOne,
        sessionId: "two",
        chatId: "c2",
        workflowRunId: "r2",
        lifecycleVersion: 4,
      };
      const eventThree = { ...eventTwo, chatId: "c3", workflowRunId: "r3" };
      const captureFor = async (event: typeof eventOne) => {
        // Fixture simulates actual stream ownership before terminal CAS;
        // no evidence may be minted from an already-settled stream.
        process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE = "isolated-canary";
        process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID =
          state.machineId;
        await client`update chats set active_stream_id=${event.workflowRunId} where id=${event.chatId}`;
        const proof = await capture(event);
        await client`update chats set active_stream_id=null,last_settled_stream_id=${event.workflowRunId} where id=${event.chatId}`;
        if (!proof)
          throw new Error("fixture expected active-stream activity proof");
        return { ...event, terminalActivity: proof };
      };
      const one = await captureFor(eventOne);
      const two = await captureFor(eventTwo);
      const three = await captureFor(eventThree);
      expect(await capture(eventTwo)).toBeNull();
      const rows = async () =>
        Array.from(
          await client`select id,lifecycle_run_id,hibernate_after,sandbox_state from sessions order by id`,
        );
      const before = await rows();
      delete process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE;
      // A known gate-off completion must not wait on this separate owner
      // UPDATE lock: it only reads the persisted plan.
      await client.begin(async (tx) => {
        await tx`select id from users where id='owner' for update`;
        await kick(one);
      });
      expect(starts).toHaveLength(0);
      expect(await rows()).toEqual(before);
      process.env.ENTRY_ENABLE_VERIFIED_BOXD_DELETE = "isolated-canary";
      process.env.ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID =
        state.machineId;

      const skipped = async () => {
        const before = await rows();
        expect((await claim(one, runId())).status).toBe("skipped");
        expect(await rows()).toEqual(before);
      };
      for (const status of ["queued", "running", "sleeping", "resuming"]) {
        await client`update chats set status=${status} where id='c2'`;
        await skipped();
      }
      await client`update chats set status='failed',active_stream_id='unconfirmed' where id='c2'`;
      await skipped();
      await client`update chats set active_stream_id=null,queued_prompts='[{"id":"queued"}]' where id='c2'`;
      await skipped();
      await client`update chats set queued_prompts=null where id='c2'`;
      await client`update sessions set active_sandbox_command='{"cmdId":"old-writer","startedAt":1}' where id='two'`;
      await skipped();
      await client`update sessions set active_sandbox_command=null,sandbox_provisioning_run_id='reserved' where id='two'`;
      await skipped();
      await client`update sessions set sandbox_provisioning_run_id=null where id='two'`;
      await client`insert into sandbox_admissions(id,user_id,session_id,status,requested_vcpus,expires_at) values ('a','owner','two','uncertain',1,now()-interval '1 hour')`;
      await skipped();
      await client`delete from sandbox_admissions where id='a'`;
      await client`insert into automation_runs(id,automation_id,user_id,session_id,chat_id,status) values ('run','auto','owner','two','c2','running')`;
      await skipped();
      await client`update automation_runs set status='failed' where id='run'`;
      await client`insert into pr_review_runs(id,user_id,repo_owner,repo_name,pr_number,head_sha,session_id,chat_id,status) values ('pr','owner','fixture','fixture',1,'fixture','two','c2','queued')`;
      await skipped();
      await client`update pr_review_runs set status='cancelled' where id='pr'`;
      await client`update sessions set lifecycle_run_id='verified-cleanup:receipt' where id='two'`;
      await skipped();
      await client`update sessions set lifecycle_run_id='lifecycle:legacy' where id='two'`;
      await skipped();
      await client`update sessions set lifecycle_run_id='lifecycle-boxd-v2:old2' where id='two'`;
      await client`insert into sessions(id,user_id,title,sandbox_state,lifecycle_state) values ('foreign','other','fixture','{"type":"boxd","machineId":"fixture-vm","machineName":"fixture-vm"}'::jsonb,'active')`;
      await skipped();
      await client`delete from sessions where id='foreign'`;

      expect(
        (await claim({ ...one, workflowRunId: "superseded" }, runId())).status,
      ).toBe("skipped");
      expect(
        (await claim({ ...one, lifecycleVersion: 2 }, runId())).status,
      ).toBe("skipped");
      for (const plan of [
        "builder_weekly",
        "builder_monthly",
        "scale_weekly",
        "scale_monthly",
      ]) {
        await client`update users set plan=${plan} where id='owner'`;
        expect((await claim(one, runId())).status).toBe("not-shared");
      }
      await client`update users set plan='sprint_monthly' where id='owner'`;
      expect(await rows()).toEqual(before);

      // All slots are already owned by durable schedulers. Never clear a
      // valid old lease to make room for a replacement that might not start.
      expect((await claim(one, runId())).status).toBe("scheduler-retained");
      await kick(one);
      expect(starts).toHaveLength(0);
      expect(await rows()).toEqual(before);
      await client`update sessions set lifecycle_run_id=null where id='two'`;

      // Despite a new status timestamp, a delayed terminal notification
      // retains its immutable pre-settlement evidence. No fresh capture
      // from a settled stream is allowed. Test sibling and deadline-only
      // changes at one-microsecond granularity.
      const [older] =
        await client`select last_activity_at::text as activity,hibernate_after::text as deadline from sessions where id='one'`;
      await client`update sessions set last_activity_at=last_activity_at+interval '1 microsecond',hibernate_after=hibernate_after+interval '1 microsecond' where id='one'`;
      await client`update chats set run_status_updated_at=now()+interval '1 day' where id='c2'`;
      const touched = await rows();
      expect((await claim(two, runId())).status).toBe("activity-newer");
      expect(await capture(eventTwo)).toBeNull();
      await kick(two);
      expect(starts).toHaveLength(0);
      expect(await rows()).toEqual(touched);
      await client`update sessions set last_activity_at=${older!.activity}::timestamp where id='one'`;
      expect((await claim(two, runId())).status).toBe("activity-newer");
      await client`update sessions set hibernate_after=${older!.deadline}::timestamp where id='one'`;
      expect((await claim(eventTwo, runId())).status).toBe("activity-newer");

      // Exercise each terminal outcome and preserve the sibling scheduler.
      for (const event of [one, two, three]) {
        expect((await claim(event, runId())).status).toBe("claimed");
        expect((await rows())[0]!.lifecycle_run_id).toBe(
          "lifecycle-boxd-v2:old1",
        );
        await client`update sessions set lifecycle_run_id=null where id='two'`;
      }

      // A synthetic refused start and unknown acknowledgement are both
      // conservatively retained because the current SDK API does not expose
      // a definitive non-admission proof. No sibling scheduler is erased.
      failStart = "refused";
      await kick(one);
      expect(starts).toHaveLength(1);
      expect((await rows())[0]!.lifecycle_run_id).toBe(
        "lifecycle-boxd-v2:old1",
      );
      await kick(two);
      expect(starts).toHaveLength(1);
      await client`update sessions set lifecycle_run_id=null where id='two'`; // fixture reset only
      failStart = "unknown";
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => kick([one, two, three][i % 3]!)),
      );
      expect(starts).toHaveLength(2);
      const after = await rows();
      const winner = after.find(
        (row) =>
          typeof row.lifecycle_run_id === "string" &&
          row.lifecycle_run_id.startsWith("lifecycle-boxd-v2:last-worker:"),
      )!;
      expect(winner.id).toBe("two");
      expect(after[0]!.lifecycle_run_id).toBe("lifecycle-boxd-v2:old1");
      expect(after.map((row) => row.hibernate_after)).toEqual(
        before.map((row) => row.hibernate_after),
      );
      expect(after.map((row) => row.sandbox_state)).toEqual(
        before.map((row) => row.sandbox_state),
      );
      const startArgs = starts[1]![1] as unknown[];
      expect(startArgs[0]).toBe(winner.id);
      expect(startArgs[1]).toBe("shared-last-worker-finished");
      expect(startArgs[2]).toBe(winner.lifecycle_run_id);
      const scope = startArgs[4] as BoxdLifecycleClaimScope;
      expect(await current(winner.id, winner.lifecycle_run_id, scope)).toBe(
        true,
      );
      await kick(two);
      expect(starts).toHaveLength(2);
      await client`update chats set status='running' where id='c3'`;
      expect(await current(winner.id, winner.lifecycle_run_id, scope)).toBe(
        false,
      );
      await client`update chats set status='cancelled' where id='c3'`;
      await client`update users set plan='scale_monthly' where id='owner'`;
      expect(await current(winner.id, winner.lifecycle_run_id, scope)).toBe(
        false,
      );
      await client`update users set plan='sprint_monthly' where id='owner'`;
      await client`update sessions set lifecycle_version=lifecycle_version+1 where id='two'`;
      expect(await current(winner.id, winner.lifecycle_run_id, scope)).toBe(
        false,
      );
      await client`update sessions set lifecycle_version=4 where id='two'`;

      const { cleanupBoxdWorkspace } = await import("./verified-boxd-cleanup");
      const cleanup = (
        candidateScope: BoxdLifecycleClaimScope,
        lease: string,
      ) =>
        cleanupBoxdWorkspace("two", {
          expectedMachineId: state.machineId,
          expectedLifecycle: {
            userId: "owner",
            lifecycleVersion: 4,
            runId: lease,
            sharedTerminalActivity: candidateScope.sharedTerminalActivity,
          },
        });
      // Actual preclaim transaction rejects a queued prompt arriving after
      // the evaluator's earlier successful check.
      expect(await current(winner.id, winner.lifecycle_run_id, scope)).toBe(
        true,
      );
      await client`update chats set queued_prompts='[{"id":"late"}]' where id='c1'`;
      expect(await cleanup(scope, winner.lifecycle_run_id)).toBe(false);
      expect(providerConnects).toBe(0);
      await client`update chats set queued_prompts=null where id='c1'`;

      // A completed manual operation may only advance activity/deadline,
      // not the lifecycle version. Even a PG sub-millisecond update must
      // invalidate this old immediate candidate at actual cleanup claim.
      await client`update sessions set last_activity_at=last_activity_at+interval '1 microsecond',hibernate_after=hibernate_after+interval '1 second' where id='one'`;
      expect(await current(winner.id, winner.lifecycle_run_id, scope)).toBe(
        false,
      );
      expect(await cleanup(scope, winner.lifecycle_run_id)).toBe(false);
      expect(providerConnects).toBe(0);
      expect((await rows())[0]!.lifecycle_run_id).toBe(
        "lifecycle-boxd-v2:old1",
      );

      const fresh = async () => {
        await client`update sessions set lifecycle_state='active', lifecycle_run_id=case when id='one' then 'lifecycle-boxd-v2:old1' else null end`;
        const lease = runId();
        const fixtureFresh = await captureFor(eventTwo);
        const candidate = await claim(fixtureFresh, lease);
        if (candidate.status !== "claimed")
          throw new Error("fixture expected fresh candidate");
        return { lease, scope: candidate.scope };
      };
      const latePlan = await fresh();
      await client`update users set plan='builder_monthly' where id='owner'`;
      expect(await cleanup(latePlan.scope, latePlan.lease)).toBe(false);
      expect(providerConnects).toBe(0);
      await client`update users set plan='sprint_monthly' where id='owner'`;

      // Inject a new durable consumer while the mocked archive is being
      // generated, after initial claim commits. Actual receipt transaction
      // must abort; a provider deletion is never dispatched.
      const lateManaged = await fresh();
      onArchive = () =>
        client`update automation_runs set status='running' where id='run'`;
      await expect(
        cleanup(lateManaged.scope, lateManaged.lease),
      ).rejects.toThrow(
        "Shared terminal cleanup activity or consumers changed",
      );
      expect(providerDeletes).toBe(0);
      expect(
        (await rows()).every(
          (row) =>
            row.sandbox_state !== null &&
            !row.lifecycle_run_id?.startsWith("verified-cleanup:delete:"),
        ),
      ).toBe(true);
      await client`update automation_runs set status='failed' where id='run'`;

      const receiptPlan = await fresh();
      onArchive = () =>
        client`update users set plan='scale_monthly' where id='owner'`;
      await expect(
        cleanup(receiptPlan.scope, receiptPlan.lease),
      ).rejects.toThrow("Workspace cleanup owner changed");
      expect(providerDeletes).toBe(0);
      await client`update users set plan='sprint_monthly' where id='owner'`;

      const receiptActivity = await fresh();
      onArchive = () =>
        client`update sessions set hibernate_after=hibernate_after+interval '1 microsecond' where id='one'`;
      await expect(
        cleanup(receiptActivity.scope, receiptActivity.lease),
      ).rejects.toThrow(
        "Shared terminal cleanup activity or consumers changed",
      );
      expect(providerDeletes).toBe(0);
      expect(providerConnects).toBe(3);
    } finally {
      for (const [key, value] of [
        ["ENTRY_ENABLE_VERIFIED_BOXD_DELETE", old.gate],
        ["ENTRY_VERIFIED_BOXD_DELETE_CANARY_MACHINE_ID", old.canary],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await client.end();
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  30_000,
);
