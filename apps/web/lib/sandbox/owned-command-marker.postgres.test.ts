import { expect, mock, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/lib/db/schema";

// Explicit fixture-only loopback database; never fall back to production URL.
const port = Number(process.env.ENTRY_OWNED_MARKER_TEST_PORT);
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "atomic owned-run marker integrity preserves legacy writers and exact late clears",
  async () => {
    const sql = postgres({
      host: "127.0.0.1",
      port,
      username: "fixture",
      password: "fixture-local-only",
      database: "postgres",
      max: 8,
      connect_timeout: 3,
      onnotice: () => {},
    });
    const db = drizzle(sql, { schema });
    mock.module("@/lib/db/client", () => ({ db }));
    const checkpoints = mock(async () => {});
    mock.module("./workspace-autosave-kick", () => ({
      queueWorkspaceCheckpoint: checkpoints,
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
      await sql`insert into users(id,username) values ('u','fixture-owner'),('v','fixture-other')`;
      for (const [id, machine] of [
        ["same", "fixture-same"],
        ["other", "fixture-other"],
        ["shared-a", "fixture-shared"],
        ["shared-b", "fixture-shared"],
      ]) {
        await sql`insert into sessions(id,user_id,title,status,sandbox_state,lifecycle_state) values (${id},'u','fixture','completed',${JSON.stringify({ type: "boxd", machineId: machine, machineName: machine })}::jsonb,'active')`;
        await sql`insert into chats(id,session_id,title,status) values (${id + "-chat"},${id},'fixture','idle')`;
      }
      await sql`insert into chats(id,session_id,title,status) values ('same-second','same','fixture','idle')`;
      const {
        getSessionById,
        claimChatActiveStreamAndMarkRunning,
        recordOwnedActiveSandboxCommand: record,
        clearOwnedActiveSandboxCommand: clear,
      } = await import("@/lib/db/sessions");
      const { acquireWorkspaceOperation } =
        await import("./workspace-operation-lease");
      const row = async (id: string) => {
        const found = await getSessionById(id, { omitCachedDiff: true });
        if (!found) throw new Error("missing fixture");
        return found;
      };
      const write = (
        sessionId: string,
        chatId: string,
        workflowRunId: string,
        cmdId: string,
        userId = "u",
      ) =>
        record({
          sessionId,
          chatId,
          workflowRunId,
          userId,
          command: {
            cmdId,
            command: "synthetic-no-op",
            cwd: "/fixture",
            startedAt: 1,
          },
        });
      const clearMarker = (
        sessionId: string,
        workflowRunId: string,
        cmdId: string,
        userId = "u",
        touchActivity = true,
      ) => clear({ sessionId, workflowRunId, cmdId, userId, touchActivity });

      // Genuine legacy manual marker writes before chat claim. New metadata
      // callback cannot overwrite it, nor late-clear it. Legacy exact release
      // still works and triggers its original checkpoint callback once.
      const release = await acquireWorkspaceOperation(
        await row("same"),
        "fixture-manual",
      );
      const manual = (await row("same")).activeSandboxCommand;
      expect(manual?.cmdId).toStartWith("manual-op:");
      expect(
        await claimChatActiveStreamAndMarkRunning("same-chat", "run-a"),
      ).toBe(true);
      expect(await write("same", "same-chat", "run-a", "fixture-cmd-a")).toBe(
        false,
      );
      expect((await row("same")).activeSandboxCommand).toEqual(manual);
      await clearMarker("same", "run-a", "fixture-cmd-a");
      expect((await row("same")).activeSandboxCommand).toEqual(manual);
      await release();
      expect((await row("same")).activeSandboxCommand).toBeNull();
      expect(checkpoints).toHaveBeenCalledTimes(1);

      // Original run's owned marker succeeds, wrong actor, exact stale run,
      // or current run in another session cannot write it.
      expect(await write("same", "same-chat", "run-a", "fixture-cmd-a")).toBe(
        true,
      );
      const owned = (await row("same")).activeSandboxCommand;
      expect(owned).toMatchObject({
        cmdId: "fixture-cmd-a",
        workflowRunId: "run-a",
      });
      expect(
        await write("same", "same-chat", "run-a", "wrong-owner", "v"),
      ).toBe(false);
      expect(await write("same", "same-chat", "stale-run", "wrong-run")).toBe(
        false,
      );
      expect(
        await claimChatActiveStreamAndMarkRunning("other-chat", "other-run"),
      ).toBe(true);
      expect(await write("same", "other-chat", "other-run", "wrong-chat")).toBe(
        false,
      );
      expect((await row("same")).activeSandboxCommand).toEqual(owned);

      // Same-session unrelated current workflow is not permitted to clobber.
      expect(
        await claimChatActiveStreamAndMarkRunning("same-second", "run-b"),
      ).toBe(true);
      expect(await write("same", "same-second", "run-b", "other-cmd")).toBe(
        false,
      );
      await clearMarker("same", "run-b", "fixture-cmd-a");
      expect((await row("same")).activeSandboxCommand).toEqual(owned);

      // Preserve existing same-workflow replacement semantics (parallel
      // callbacks can both record; latest holds marker). Old completion can
      // never erase latest marker or touch activity timestamp on mismatch.
      const two = await Promise.all([
        write("same", "same-chat", "run-a", "fixture-parallel-1"),
        write("same", "same-chat", "run-a", "fixture-parallel-2"),
      ]);
      expect(two).toEqual([true, true]);
      const latest = await row("same");
      const current = latest.activeSandboxCommand?.cmdId;
      if (!current) throw new Error("expected exact marker");
      expect(["fixture-parallel-1", "fixture-parallel-2"]).toContain(current);
      const previous =
        current === "fixture-parallel-1"
          ? "fixture-parallel-2"
          : "fixture-parallel-1";
      const activity = latest.lastActivityAt?.getTime();
      expect(typeof activity).toBe("number");
      await clearMarker("same", "run-a", previous);
      await clearMarker("same", "run-a", current, "v");
      expect((await row("same")).activeSandboxCommand?.cmdId).toBe(current);
      expect((await row("same")).lastActivityAt?.getTime()).toBe(activity);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await clearMarker("same", "run-a", current);
      const cleared = await row("same");
      expect(cleared.activeSandboxCommand).toBeNull();
      expect(cleared.lastActivityAt!.getTime()).toBeGreaterThan(activity!);

      // Legacy clear helper callers that did not touch activity remain
      // compatible. Exact successful new callback does touch it.
      expect(await write("same", "same-chat", "run-a", "legacy-clear")).toBe(
        true,
      );
      const beforeLegacy = (await row("same")).lastActivityAt?.getTime();
      await clearMarker("same", "run-a", "legacy-clear", "u", false);
      expect((await row("same")).lastActivityAt?.getTime()).toBe(beforeLegacy);

      // Autosave/manual markers are not agent command metadata even if a
      // stale or malformed marker carries this workflowRunId.
      for (const cmdId of ["autosave:fixture", "manual-op:terminal:fixture"]) {
        const foreign = {
          cmdId,
          command: "fixture",
          cwd: "",
          startedAt: 1,
          workflowRunId: "run-a",
        };
        await sql`update sessions set active_sandbox_command=${JSON.stringify(foreign)}::jsonb where id='same'`;
        expect(
          await write("same", "same-chat", "run-a", "must-not-clobber"),
        ).toBe(false);
        expect((await row("same")).activeSandboxCommand).toEqual(foreign);
        await clearMarker("same", "run-a", cmdId);
        expect((await row("same")).activeSandboxCommand).toEqual(foreign);
      }
      await sql`update sessions set active_sandbox_command=null where id='same'`;
      expect(
        await write("same", "same-chat", "run-a", "manual-op:forged"),
      ).toBe(false);
      expect(await write("same", "same-chat", "run-a", "autosave:forged")).toBe(
        false,
      );
      expect((await row("same")).activeSandboxCommand).toBeNull();

      // Archived / cleanup fence cannot get a late metadata marker.
      await sql`update sessions set lifecycle_state='hibernating',lifecycle_run_id='verified-cleanup:fixture' where id='same'`;
      expect(await write("same", "same-chat", "run-a", "late-cleanup")).toBe(
        false,
      );
      expect((await row("same")).activeSandboxCommand).toBeNull();
      await sql`update sessions set lifecycle_state='active',lifecycle_run_id=null where id='same'`;
      await sql`update sessions set status='archived' where id='same'`;
      expect(await write("same", "same-chat", "run-a", "late-archive")).toBe(
        false,
      );
      await sql`update sessions set status='completed' where id='same'`;
      await sql`update chats set status='cancelled' where id='same-chat'`;
      expect(await write("same", "same-chat", "run-a", "late-cancel")).toBe(
        false,
      );

      // Metadata-only protection does not serialize sibling provider
      // operations: preserve current independent row semantics and the
      // sibling's manual fence, explicitly not a global execution interlock.
      const siblingRelease = await acquireWorkspaceOperation(
        await row("shared-b"),
        "fixture-sibling",
      );
      const siblingMarker = (await row("shared-b")).activeSandboxCommand;
      expect(
        await claimChatActiveStreamAndMarkRunning(
          "shared-a-chat",
          "shared-run",
        ),
      ).toBe(true);
      expect(
        await write("shared-a", "shared-a-chat", "shared-run", "shared-marker"),
      ).toBe(true);
      expect((await row("shared-b")).activeSandboxCommand).toEqual(
        siblingMarker,
      );
      await clearMarker("shared-a", "shared-run", "shared-marker");
      expect((await row("shared-b")).activeSandboxCommand).toEqual(
        siblingMarker,
      );
      await siblingRelease();
      expect(checkpoints).toHaveBeenCalledTimes(2);
      expect((await row("other")).activeSandboxCommand).toBeNull();
    } finally {
      await sql.end();
    }
  },
  60_000,
);
