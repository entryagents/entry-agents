import { expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

// Disposable localhost only. Never read POSTGRES_URL or a remote endpoint.
const port = Number(process.env.LIFECYCLE_HANDOFF_TEST_PORT);
const lease = "lifecycle-boxd-v2:fixture";
const scope = { userId: "u", machineId: "vm", lifecycleVersion: 5 };
const witness = { chatId: "c", streamId: "wrun_fixture" };

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

async function waitBeforeCompletion<T>(
  ready: Promise<T>,
  worker: PromiseLike<unknown>,
  label: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ready,
      Promise.resolve(worker).then(() => {
        throw new Error(`${label}: writer completed before fixture barrier`);
      }),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`${label}: fixture barrier timed out`));
        }, 3000);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "actual lifecycle handoff helper serializes with a terminal stream clear",
  async () => {
    const name = "lifecycle_handoff_" + crypto.randomUUID().replaceAll("-", "");
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      password: "",
      max: 1,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const client = postgres({ ...opts, database: name, onnotice: () => {} });
    const writer = postgres({ ...opts, database: name });
    const observer = postgres({ ...opts, database: name });
    let created = false;
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      const dir = join(import.meta.dirname, "migrations");
      const journal = JSON.parse(
        await readFile(join(dir, "meta", "_journal.json"), "utf8"),
      ) as { entries: { idx: number; tag: string }[] };
      const seen = new Set<string>();
      for (const [index, entry] of journal.entries.entries()) {
        if (
          entry.idx !== index ||
          !/^\d{4}_[a-z0-9_]+$/.test(entry.tag) ||
          seen.has(entry.tag)
        )
          throw new Error("Invalid migration journal ordering");
        seen.add(entry.tag);
        const migration = await readFile(join(dir, `${entry.tag}.sql`), "utf8");
        for (const stmt of migration.split("--> statement-breakpoint")) {
          if (stmt.trim()) await client.unsafe(stmt);
        }
      }
      // Bound fixture waits only. No product connection configuration change.
      await client`set statement_timeout = '10s'`;
      await writer`set statement_timeout = '10s'`;
      await observer`set statement_timeout = '10s'`;
      await observer`insert into users(id,username) values ('u','fixture')`;
      await observer`insert into sessions(id,user_id,title,status,sandbox_state,snapshot_url,snapshot_size_bytes,lifecycle_state,lifecycle_version,lifecycle_run_id)
        values ('s','u','fixture','running','{"type":"boxd","machineId":"vm"}','r2:fixture',42,'active',5,${lease})`;
      await observer`insert into chats(id,session_id,title,active_stream_id,status)
        values ('c','s','fixture',${witness.streamId},'running')`;

      const db = drizzle(client, { schema });
      mock.module("@/lib/db/client", () => ({ db }));
      const {
        deferBoxdLifecycleWhileStreamOwned,
        compareAndSetChatActiveStreamId,
        clearSessionLifecycleRunIdIfOwned,
        claimSessionLifecycleRunId,
      } = await import("./sessions");
      const [candidate] = await client`select pg_backend_pid() as pid`;
      const [terminal] = await writer`select pg_backend_pid() as pid`;
      const [control] = await observer`select pg_backend_pid() as pid`;

      const reset = async () => {
        await observer`update sessions set lifecycle_run_id=${lease},
          lifecycle_state='active', lifecycle_version=5,
          sandbox_state='{"type":"boxd","machineId":"vm"}' where id='s'`;
        await observer`update chats set active_stream_id=${witness.streamId},
          status='running' where id='c'`;
      };
      const readState = async () => {
        const [row] = await observer`select lifecycle_run_id,lifecycle_state,
          sandbox_state,snapshot_url,snapshot_size_bytes from sessions where id='s'`;
        return row;
      };
      const awaitBlocked = async (pid: number, by: number) => {
        for (let attempt = 0; attempt < 100; attempt++) {
          const [row] =
            await observer`select ${by}::int = any(pg_blocking_pids(${pid}::int)) as blocked`;
          if (row?.blocked) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error("Expected exact PostgreSQL lock edge was not observed");
      };
      const requireRetained = async () => {
        expect(await readState()).toMatchObject({
          lifecycle_run_id: lease,
          lifecycle_state: "active",
          sandbox_state: { type: "boxd", machineId: "vm" },
          snapshot_url: "r2:fixture",
          snapshot_size_bytes: 42,
        });
      };

      // RED: actual legacy helpers lose ownership if the finish wins, its
      // normal kick sees the old lease, then the old lifecycle releases.
      expect(
        await compareAndSetChatActiveStreamId("c", witness.streamId, null),
      ).toBe(true);
      expect(await claimSessionLifecycleRunId("s", "replacement", scope)).toBe(
        false,
      );
      expect(await clearSessionLifecycleRunIdIfOwned("s", lease)).toBe(true);
      expect((await readState())?.lifecycle_run_id).toBeNull();

      // GREEN: exact same order; no stream witness now, old owner remains.
      await reset();
      expect(
        await compareAndSetChatActiveStreamId("c", witness.streamId, null),
      ).toBe(true);
      expect(await claimSessionLifecycleRunId("s", "replacement", scope)).toBe(
        false,
      );
      expect(
        await deferBoxdLifecycleWhileStreamOwned("s", lease, scope, witness),
      ).toBe(false);
      await requireRetained();

      // Actual terminal row lock first; candidate's exact chat predicate
      // must be rechecked after the writer clears and commits.
      await reset();
      const chatLocked = gate();
      const finishCommit = gate();
      const finishFirst = writer.begin(async (tx) => {
        await tx`select id from chats where id='c' for update`;
        chatLocked.open();
        await finishCommit.wait;
        await tx`update chats set active_stream_id=null,status='completed'
          where id='c' and active_stream_id=${witness.streamId}`;
      });
      let later: Promise<boolean> | undefined;
      try {
        await waitBeforeCompletion(
          chatLocked.wait,
          finishFirst,
          "terminal chat lock",
        );
        later = deferBoxdLifecycleWhileStreamOwned("s", lease, scope, witness);
        await waitBeforeCompletion(
          awaitBlocked(candidate.pid, terminal.pid),
          later,
          "candidate waiting for terminal chat lock",
        );
      } finally {
        finishCommit.open();
        await Promise.allSettled([finishFirst, later]);
      }
      await finishFirst;
      expect(await later).toBe(false);
      await requireRetained();

      // Continuity pilot's terminal lock order: session SHARE before chat
      // UPDATE. The candidate blocks on session, then observes the clear.
      await reset();
      const pilotLocked = gate();
      const pilotCommit = gate();
      const pilot = writer.begin(async (tx) => {
        await tx`select id from sessions where id='s' for share`;
        await tx`select id from chats where id='c' for update`;
        pilotLocked.open();
        await pilotCommit.wait;
        await tx`update chats set active_stream_id=null,status='completed'
          where id='c' and active_stream_id=${witness.streamId}`;
      });
      let pilotLater: Promise<boolean> | undefined;
      try {
        await waitBeforeCompletion(
          pilotLocked.wait,
          pilot,
          "pilot terminal locks",
        );
        pilotLater = deferBoxdLifecycleWhileStreamOwned(
          "s",
          lease,
          scope,
          witness,
        );
        await waitBeforeCompletion(
          awaitBlocked(candidate.pid, terminal.pid),
          pilotLater,
          "candidate waiting for pilot locks",
        );
      } finally {
        pilotCommit.open();
        await Promise.allSettled([pilot, pilotLater]);
      }
      await pilot;
      expect(await pilotLater).toBe(false);
      await requireRetained();

      // Test-only BEFORE UPDATE trigger pauses the actual product helper
      // after it acquired the session and witness chat locks. No schema
      // change outside this isolated temporary database.
      await reset();
      await observer.unsafe(`
        create function fixture_pause_release() returns trigger language plpgsql as $$
        begin
          if old.lifecycle_run_id is not null and new.lifecycle_run_id is null then
            perform pg_advisory_xact_lock(120641);
          end if;
          return new;
        end; $$`);
      await observer.unsafe(`create trigger fixture_pause_release before update on sessions
        for each row execute function fixture_pause_release()`);
      await observer`select pg_advisory_lock(120641)`;
      const deferFirst = deferBoxdLifecycleWhileStreamOwned(
        "s",
        lease,
        scope,
        witness,
      );
      let terminalClear: PromiseLike<{ id: string }[]> | undefined;
      try {
        await waitBeforeCompletion(
          awaitBlocked(candidate.pid, control.pid),
          deferFirst,
          "candidate waiting at release trigger",
        );
        terminalClear = writer<
          { id: string }[]
        >`update chats set active_stream_id=null,status='completed'
          where id='c' and active_stream_id=${witness.streamId} returning id`.execute();
        await waitBeforeCompletion(
          awaitBlocked(terminal.pid, candidate.pid),
          terminalClear,
          "terminal waiting for candidate chat lock",
        );
      } finally {
        await observer`select pg_advisory_unlock(120641)`;
        await Promise.allSettled([deferFirst, terminalClear]);
      }
      expect(await deferFirst).toBe(true);
      expect(await terminalClear).toHaveLength(1);
      expect(await claimSessionLifecycleRunId("s", "replacement", scope)).toBe(
        true,
      );
      expect(await claimSessionLifecycleRunId("s", "duplicate", scope)).toBe(
        false,
      );
      expect(
        await deferBoxdLifecycleWhileStreamOwned("s", lease, scope, witness),
      ).toBe(false);
      expect((await readState())?.lifecycle_run_id).toBe("replacement");
      await observer`drop trigger fixture_pause_release on sessions`;
      await observer`drop function fixture_pause_release()`;

      // Stale/cancelled/changed witness and destructive marker are retained.
      await reset();
      await observer`update chats set status='cancelled' where id='c'`;
      expect(
        await deferBoxdLifecycleWhileStreamOwned("s", lease, scope, witness),
      ).toBe(false);
      await requireRetained();
      await reset();
      await observer`update sessions set lifecycle_run_id='verified-cleanup:delete:retained'
        where id='s'`;
      expect(
        await deferBoxdLifecycleWhileStreamOwned("s", lease, scope, witness),
      ).toBe(false);
      expect((await readState())?.lifecycle_run_id).toBe(
        "verified-cleanup:delete:retained",
      );
      await reset();
      await observer`update sessions set lifecycle_version=6 where id='s'`;
      expect(
        await deferBoxdLifecycleWhileStreamOwned("s", lease, scope, witness),
      ).toBe(false);
      await requireRetained();
    } finally {
      await Promise.all([
        client.end({ timeout: 1 }),
        writer.end({ timeout: 1 }),
        observer.end({ timeout: 1 }),
      ]);
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  60_000,
);
