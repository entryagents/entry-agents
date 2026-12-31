import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/lib/db/schema";

const port = Number(process.env.ENTRY_AUTOSAVE_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "immutable checkpoint publishes only for the same locked workspace generation",
  async () => {
    let checkpointQueries: string[] | undefined;
    const sql = postgres({
      host: "127.0.0.1",
      port,
      username: "fixture",
      password: "fixture-local-only",
      database: "postgres",
      max: 8,
      connect_timeout: 3,
      onnotice: () => {},
      debug: (_connection, query) => {
        checkpointQueries?.push(query);
      },
    });
    const db = drizzle(sql, { schema });
    let afterLockedSelection: (() => Promise<unknown>) | undefined;
    // Execute the real SQL transaction and SELECT FOR UPDATE. Pause exactly
    // after its result is received, before the production pointer UPDATE.
    // The fixture's separate SQL connection commits the new member then.
    const fixtureDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "transaction")
          return Reflect.get(target, property, receiver);
        return async (fn: (tx: unknown) => Promise<unknown>) =>
          target.transaction(async (tx) => {
            const wrapped = new Proxy(tx, {
              get(transaction, key, innerReceiver) {
                if (key !== "select" || !afterLockedSelection)
                  return Reflect.get(transaction, key, innerReceiver);
                return (fields: Parameters<typeof transaction.select>[0]) => ({
                  from: (table: typeof schema.sessions) => ({
                    where: (condition: SQL | undefined) => ({
                      orderBy: (column: typeof schema.sessions.id) => ({
                        for: async (lock: "update") => {
                          const locked = await transaction
                            .select(fields)
                            .from(table)
                            .where(condition)
                            .orderBy(column)
                            .for(lock);
                          const inject = afterLockedSelection;
                          afterLockedSelection = undefined;
                          await inject?.();
                          return locked;
                        },
                      }),
                    }),
                  }),
                });
              },
            });
            return fn(wrapped);
          });
      },
    });
    mock.module("@/lib/db/client", () => ({ db: fixtureDb }));
    const realSandbox = await import("@entry-agents/sandbox");
    const connectSandbox = mock(async () => ({ workingDirectory: "/fixture" }));
    mock.module("@entry-agents/sandbox", () => ({
      ...realSandbox,
      connectSandbox,
    }));
    let duringUpload: (() => Promise<unknown>) | undefined;
    const mockArchives = new Map<string, number>();
    const oldSnapshot = "r2:fixture-old";
    let uploads = 0;
    const saveVerifiedSandboxWorkspaceToR2 = mock(
      async (params: { projectId?: string | null; sessionId: string }) => {
        const url = `r2:fixture/${params.projectId ?? params.sessionId}/generation-${++uploads}`;
        mockArchives.set(url, 22);
        await duringUpload?.();
        return { snapshotUrl: url, bytes: 22 };
      },
    );
    const realR2SandboxIO = await import("./r2-sandbox-io");
    mock.module("./r2-sandbox-io", () => ({
      ...realR2SandboxIO,
      saveVerifiedSandboxWorkspaceToR2,
    }));
    try {
      const dir = join(import.meta.dirname, "../db/migrations");
      for (const file of (await readdir(dir))
        .filter((n) => /^\d{4}_.*\.sql$/.test(n))
        .sort()) {
        for (const stmt of (await readFile(join(dir, file), "utf8")).split(
          "--> statement-breakpoint",
        )) {
          if (stmt.trim()) await sql.unsafe(stmt);
        }
      }
      await sql`insert into users(id,username) values ('u','fixture-owner')`;
      await sql`insert into projects(id,user_id,name) values ('p','u','fixture p'),('q','u','fixture q')`;
      const { updateSession, getSessionById } =
        await import("@/lib/db/sessions");
      const { checkpointBoxdWorkspace } = await import("./workspace-autosave");
      const row = async (id: string) => {
        const found = await getSessionById(id, { omitCachedDiff: true });
        if (!found) throw new Error("missing fixture");
        return found;
      };
      const results: Record<string, unknown> = {};
      for (const scenario of [
        "normal",
        "project-change",
        "generation-change",
        "archived",
        "pointer-change",
        "title-change",
      ]) {
        const state = JSON.stringify({
          type: "boxd",
          machineId: `fixture-${scenario}`,
          machineName: `fixture-${scenario}`,
        });
        await sql`insert into sessions(id,user_id,project_id,title,status,sandbox_state,lifecycle_state,snapshot_url,snapshot_created_at,snapshot_size_bytes,last_activity_at) values (${scenario},'u','p','fixture','completed',${state}::jsonb,'active',${oldSnapshot},'2026-01-01',11,'2026-01-01')`;
        if (scenario === "normal") {
          // A deliberately large Git diff must remain stored but never be
          // transferred in the checkpoint's initial, locking or CAS reads.
          await sql`update sessions set cached_diff = jsonb_build_object('patch', repeat('x', 1048576)) where id = ${scenario}`;
          checkpointQueries = [];
        }
        duringUpload = async () => {
          expect((await row(scenario)).activeSandboxCommand?.cmdId).toMatch(
            /^autosave:/,
          );
          switch (scenario) {
            case "project-change":
              await updateSession(scenario, { projectId: "q" });
              break;
            case "generation-change":
              await updateSession(scenario, { lifecycleVersion: 1 });
              break;
            case "archived":
              await updateSession(scenario, { status: "archived" });
              break;
            case "pointer-change":
              await updateSession(scenario, {
                snapshotUrl: "r2:fixture-newer",
              });
              break;
            case "title-change":
              await updateSession(scenario, { title: "renamed" });
              break;
          }
        };
        const result = await checkpointBoxdWorkspace(scenario);
        if (scenario === "normal") {
          const selects = checkpointQueries!.filter((query) =>
            /^select\b/i.test(query),
          );
          checkpointQueries = undefined;
          // Three production reads plus the fixture's marker check, which
          // deliberately uses the same omitCachedDiff lookup.
          expect(selects).toHaveLength(4);
          expect(
            selects.filter((query) => /for update\b/i.test(query)),
          ).toHaveLength(2);
          expect(
            selects.every((query) => !query.includes('"cached_diff"')),
          ).toBe(true);
          const [stored] =
            await sql`select octet_length(cached_diff::text) as bytes from sessions where id = ${scenario}`;
          expect(stored?.bytes).toBeGreaterThan(1048576);
        }
        const after = await row(scenario);
        expect(after.activeSandboxCommand).toBeNull();
        results[scenario] = { result, pointer: after.snapshotUrl };
      }
      console.log("fixture checkpoint outcomes", JSON.stringify(results));
      expect(results).toEqual({
        normal: { result: "saved", pointer: "r2:fixture/p/generation-1" },
        "project-change": { result: "busy", pointer: oldSnapshot },
        "generation-change": { result: "busy", pointer: oldSnapshot },
        archived: { result: "busy", pointer: oldSnapshot },
        "pointer-change": { result: "busy", pointer: "r2:fixture-newer" },
        "title-change": {
          result: "saved",
          pointer: "r2:fixture/p/generation-6",
        },
      });
      expect(mockArchives.size).toBe(6);
      expect(connectSandbox).toHaveBeenCalledTimes(6);

      // A retry after the project move uses the new folder's immutable
      // namespace rather than assigning a previous project's archive.
      duringUpload = undefined;
      expect(await checkpointBoxdWorkspace("project-change")).toBe("saved");
      expect((await row("project-change")).snapshotUrl).toBe(
        "r2:fixture/q/generation-7",
      );
      expect(mockArchives.has("r2:fixture/p/generation-2")).toBe(true);
      expect(await checkpointBoxdWorkspace("archived")).toBe("busy");
      expect(connectSandbox).toHaveBeenCalledTimes(7);

      // Both before/after groups are internally consistent, but they
      // represent different projects. The entire old upload must lose CAS.
      for (const id of ["shared-a", "shared-b"]) {
        await sql`insert into sessions(id,user_id,project_id,title,status,sandbox_state,lifecycle_state,snapshot_url,snapshot_created_at,snapshot_size_bytes,last_activity_at) values (${id},'u','p','fixture','completed','{"type":"boxd","machineId":"fixture-shared","machineName":"fixture-shared"}'::jsonb,'active',${oldSnapshot},'2026-01-01',11,'2026-01-01')`;
      }
      duringUpload = async () => {
        await updateSession("shared-a", { projectId: "q" });
        await updateSession("shared-b", { projectId: "q" });
      };
      expect(await checkpointBoxdWorkspace("shared-a")).toBe("busy");
      expect((await row("shared-a")).snapshotUrl).toBe(oldSnapshot);
      expect((await row("shared-b")).snapshotUrl).toBe(oldSnapshot);
      expect((await row("shared-a")).activeSandboxCommand).toBeNull();
      duringUpload = undefined;
      expect(await checkpointBoxdWorkspace("shared-a")).toBe("saved");
      expect((await row("shared-a")).snapshotUrl).toBe(
        "r2:fixture/q/generation-9",
      );
      expect((await row("shared-b")).snapshotUrl).toBe(
        "r2:fixture/q/generation-9",
      );
      expect(mockArchives.has("r2:fixture/p/generation-8")).toBe(true);
      expect(mockArchives.size).toBe(9);

      // A same-project archived sibling is part of the checked shared
      // workspace and may receive its pointer; an archived target cannot
      // initiate a checkpoint. A late unmatched member must never receive
      // that pointer solely by matching the machine WHERE predicate.
      await updateSession("shared-b", { status: "archived" });
      await sql`insert into sessions(id,user_id,project_id,title,status,sandbox_state,lifecycle_state,snapshot_url,snapshot_created_at,snapshot_size_bytes,last_activity_at) values ('reassigned','u','p','fixture','completed','{"type":"boxd","machineId":"fixture-other","machineName":"fixture-other"}'::jsonb,'active','r2:fixture-reassigned','2026-01-01',11,'2026-01-01')`;
      duringUpload = async () => {
        afterLockedSelection = async () => {
          await sql`insert into sessions(id,user_id,project_id,title,status,sandbox_state,lifecycle_state,snapshot_url,snapshot_created_at,snapshot_size_bytes,last_activity_at) values ('late','u','p','fixture','completed','{"type":"boxd","machineId":"fixture-shared","machineName":"fixture-shared"}'::jsonb,'active','r2:fixture-late','2026-01-01',11,'2026-01-01')`;
          await updateSession("reassigned", {
            sandboxState: {
              type: "boxd",
              machineId: "fixture-shared",
              machineName: "fixture-shared",
            },
          });
        };
      };
      expect(await checkpointBoxdWorkspace("shared-a")).toBe("saved");
      const selected = await row("shared-a");
      const sibling = await row("shared-b");
      const late = await row("late");
      console.log(
        "late member publication",
        JSON.stringify({
          selected: selected.snapshotUrl,
          sibling: sibling.snapshotUrl,
          late: late.snapshotUrl,
        }),
      );
      expect(selected.snapshotUrl).toBe("r2:fixture/q/generation-10");
      expect(sibling.snapshotUrl).toBe("r2:fixture/q/generation-10");
      expect(sibling.status).toBe("archived");
      expect(late.snapshotUrl).toBe("r2:fixture-late");
      expect(late.projectId).toBe("p");
      expect(afterLockedSelection).toBeUndefined();
      expect(selected.activeSandboxCommand).toBeNull();
      expect((await row("reassigned")).snapshotUrl).toBe(
        "r2:fixture-reassigned",
      );

      // Force a partial UPDATE RETURNING receipt using a fixture-only
      // trigger. PostgreSQL has already updated one real row when the
      // mismatch is detected; both original pointers must survive rollback.
      duringUpload = undefined;
      for (const id of ["rollback-a", "rollback-b"]) {
        await sql`insert into sessions(id,user_id,project_id,title,status,sandbox_state,lifecycle_state,snapshot_url,snapshot_created_at,snapshot_size_bytes,last_activity_at) values (${id},'u','p','fixture','completed','{"type":"boxd","machineId":"fixture-rollback","machineName":"fixture-rollback"}'::jsonb,'active',${oldSnapshot},'2026-01-01',11,'2026-01-01')`;
      }
      await sql.unsafe(`CREATE FUNCTION fixture_checkpoint_partial() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.id = 'rollback-b' AND NEW.snapshot_url IS DISTINCT FROM OLD.snapshot_url
          THEN RETURN NULL; END IF;
          RETURN NEW;
        END
        $$`);
      await sql.unsafe(`CREATE TRIGGER fixture_checkpoint_partial
        BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION fixture_checkpoint_partial()`);
      expect(await checkpointBoxdWorkspace("rollback-a")).toBe("busy");
      expect((await row("rollback-a")).snapshotUrl).toBe(oldSnapshot);
      expect((await row("rollback-b")).snapshotUrl).toBe(oldSnapshot);
      expect((await row("rollback-a")).activeSandboxCommand).toBeNull();
      expect(mockArchives.has("r2:fixture/p/generation-11")).toBe(true);
      for (const id of ["marked-a", "marked-b"]) {
        await sql`insert into sessions(id,user_id,project_id,title,status,sandbox_state,lifecycle_state,snapshot_url,snapshot_created_at,snapshot_size_bytes,last_activity_at) values (${id},'u','p','fixture','completed','{"type":"boxd","machineId":"fixture-reserved","machineName":"fixture-reserved"}'::jsonb,'active',${oldSnapshot},'2026-01-01',11,'2026-01-01')`;
      }
      await sql`update sessions set sandbox_state=sandbox_state || '{"personalWorkspace":null}'::jsonb where id='marked-b'`;
      const beforeMarkerCalls = connectSandbox.mock.calls.length;
      expect(await checkpointBoxdWorkspace("marked-a")).toBe("busy");
      expect(await checkpointBoxdWorkspace("marked-b")).toBe("unavailable");
      expect(connectSandbox.mock.calls.length).toBe(beforeMarkerCalls);
      expect((await row("marked-a")).snapshotUrl).toBe(oldSnapshot);
      expect((await row("marked-b")).snapshotUrl).toBe(oldSnapshot);
      expect((await row("marked-a")).activeSandboxCommand).toBeNull();
      expect((await row("marked-b")).activeSandboxCommand).toBeNull();
      // An unknown provider discriminator must not normalize away a
      // reserved scope marker before real provisioning / demand / lookup.
      await sql`update sessions set sandbox_state='{"type":"unknown-retired","personalWorkspace":null,"machineId":"fixture-unknown"}'::jsonb where id='marked-b'`;
      expect((await row("marked-b")).sandboxState as unknown).toEqual({
        type: "unknown-retired",
        personalWorkspace: null,
        machineId: "fixture-unknown",
      });
      const { getSessionsByUserId } = await import("@/lib/db/sessions");
      expect(
        (await getSessionsByUserId("u", { includeAllKinds: true })).find(
          (s) => s.id === "marked-b",
        )?.sandboxState,
      ).toEqual((await row("marked-b")).sandboxState);
      const { provisionSessionSandbox } = await import("./provisioning");
      await expect(
        provisionSessionSandbox({ sessionId: "marked-b", userId: "u" }),
      ).rejects.toThrow("Personal workspace requires scoped recovery");
      const { kickSandboxProvisioningWorkflow } =
        await import("./provisioning-kick");
      expect(await kickSandboxProvisioningWorkflow("marked-b")).toEqual({
        status: "skipped",
        reason: "provisioning-recovery-required",
      });
      const { createWorkspaceDemandGate } =
        await import("./workspace-demand-gate");
      let forbiddenDemandCalls = 0;
      const demand = createWorkspaceDemandGate({
        read: () => getSessionById("marked-b", { omitCachedDiff: true }),
        kick: async () => {
          forbiddenDemandCalls++;
          return { status: "started" };
        },
        readAdmission: async () => {
          forbiddenDemandCalls++;
          return null;
        },
        touch: async () => {
          forbiddenDemandCalls++;
        },
        sleep: async () => {
          forbiddenDemandCalls++;
        },
        now: Date.now,
        checkCancelled: () => {},
        onCapacityBlocked: () => {},
        onRetainedWorkspaceBlocked: () => {},
      });
      await expect(demand()).rejects.toThrow(
        "Personal workspace requires scoped recovery",
      );
      expect(forbiddenDemandCalls).toBe(0);
      expect(connectSandbox.mock.calls.length).toBe(beforeMarkerCalls);
      expect((await row("marked-b")).activeSandboxCommand).toBeNull();
    } finally {
      await sql.end();
    }
  },
  60_000,
);
