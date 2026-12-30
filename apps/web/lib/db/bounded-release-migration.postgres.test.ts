import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";

// Like the other database integration fixtures, this only connects to an
// explicitly selected disposable local PostgreSQL server, never POSTGRES_URL.
const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const web = join(import.meta.dirname, "../..");
const migrations = join(import.meta.dirname, "migrations");
const options = { host: "127.0.0.1", port, user, max: 1, connect_timeout: 3 };
type Client = ReturnType<typeof postgres>;
type Journal = { entries: { tag: string; when: number }[] };

async function withDatabase<T>(
  fn: (sql: Client, old: Client, database: string, admin: Client) => Promise<T>,
) {
  const database = `entry_bounded_${crypto.randomUUID().replace(/-/g, "")}`;
  const admin = postgres({ ...options, database: "postgres" });
  let sql: Client | undefined;
  let old: Client | undefined;
  let created = false;
  try {
    await admin`create database ${admin(database)}`;
    created = true;
    sql = postgres({ ...options, database });
    old = postgres({ ...options, database });
    return await fn(sql, old, database, admin);
  } finally {
    await old?.end({ timeout: 5 });
    await sql?.end({ timeout: 5 });
    try {
      if (created) await admin`drop database ${admin(database)}`;
    } finally {
      await admin.end({ timeout: 5 });
    }
  }
}

async function journalRows(sql: Client) {
  return (
    await sql`select hash, created_at::text as ts from drizzle.__drizzle_migrations order by created_at, hash`
  ).map((row) => ({ hash: row.hash, ts: Number(row.ts) }));
}
const expectedRows = () =>
  readMigrationFiles({ migrationsFolder: migrations }).map((file) => ({
    hash: file.hash,
    ts: file.folderMillis,
  }));

async function applyPrefix(sql: Client, nextTag: string) {
  const journal = JSON.parse(
    await readFile(join(migrations, "meta/_journal.json"), "utf8"),
  ) as Journal;
  const index = journal.entries.findIndex((entry) => entry.tag === nextTag);
  expect(index).toBeGreaterThan(0);
  const folder = await mkdtemp(join(tmpdir(), "entry-bounded-prefix-"));
  try {
    await mkdir(join(folder, "meta"));
    const entries = journal.entries.slice(0, index);
    for (const entry of entries) {
      await copyFile(
        join(migrations, `${entry.tag}.sql`),
        join(folder, `${entry.tag}.sql`),
      );
    }
    await writeFile(
      join(folder, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries }),
    );
    await migrate(drizzle(sql), { migrationsFolder: folder });
    expect(await journalRows(sql)).toEqual(expectedRows().slice(0, index));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function seedChat(sql: Client) {
  await sql`insert into public.users(id,username) values('fixture-owner','fixture-owner')`;
  await sql`insert into public.sessions(id,user_id,title,status) values('fixture-session','fixture-owner','fixture','completed')`;
  await sql`insert into public.chats(id,session_id,title,status) values('fixture-chat','fixture-session','fixture','idle')`;
  await sql`insert into public.chat_messages(id,chat_id,role,parts) values('fixture-msg','fixture-chat','user','[]'::jsonb)`;
}

async function catalog(sql: Client) {
  const [row] = await sql`select jsonb_build_object(
    'columns',(select jsonb_agg(jsonb_build_array(table_name,column_name,ordinal_position,data_type,is_nullable,column_default) order by table_name,ordinal_position) from information_schema.columns where table_schema='public'),
    'constraints',(select jsonb_agg(jsonb_build_array(c.relname,k.conname,pg_get_constraintdef(k.oid),k.convalidated) order by c.relname,k.conname) from pg_constraint k join pg_class c on c.oid=k.conrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public'),
    'indexes',(select jsonb_agg(jsonb_build_array(tablename,indexname,indexdef) order by tablename,indexname) from pg_indexes where schemaname='public')
  ) as catalog`;
  return row?.catalog;
}

function launchMigration(
  database: string,
  parameters: Record<string, string> = {},
) {
  const node = Bun.which("node");
  if (!node) throw new Error("Node executable unavailable");
  const app =
    parameters.application_name ?? `entry_bounded_${crypto.randomUUID()}`;
  const query = new URLSearchParams({
    sslmode: "disable",
    application_name: app,
    ...parameters,
  });
  const direct = `postgresql://${encodeURIComponent(user)}@127.0.0.1:${port}/${database}?${query}`;
  const started = performance.now();
  const proc = Bun.spawn([node, join(web, "lib/db/migrate.ts")], {
    cwd: web,
    env: {
      PATH: process.env.PATH ?? "",
      VERCEL_ENV: "production",
      ENTRY_BOUNDED_RELEASE_MIGRATION: "1",
      ENTRY_RELEASE_MIGRATION_DIRECT_URL: direct,
      // Deliberately not the dedicated direct test DB.
      POSTGRES_URL: `postgresql://${encodeURIComponent(user)}@127.0.0.1:1/unused_fixture`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => proc.kill(), 15_000);
  const result = Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
    .then(([exit, stdout, stderr]) => ({
      exit,
      stdout,
      stderr,
      elapsed: performance.now() - started,
    }))
    .finally(() => clearTimeout(deadline));
  return { app, proc, result };
}

function signal() {
  let done!: () => void;
  const promise = new Promise<void>((resolve) => {
    done = resolve;
  });
  return { promise, resolve: done };
}

const usablePort = port > 0 && port <= 65535;

for (const nextTag of [
  "0112_auto_decision_observations",
  "0117_segment_handoff_intent",
  "0118_scheduled_occurrence_foundation",
]) {
  test.skipIf(!usablePort)(
    `bounded actual migration rolls back ${nextTag} on a hot old writer, then retries explicitly`,
    async () => {
      await withDatabase(async (sql, old, database) => {
        await applyPrefix(sql, nextTag);
        await seedChat(sql);
        const beforeRows = await journalRows(sql);
        const beforeCatalog = await catalog(sql);
        const drain = signal();
        const opened = signal();
        let oldPid = 0;
        const oldTransaction = old.begin(async (tx) => {
          oldPid = (await tx`select pg_backend_pid() as pid`)[0]!.pid;
          await tx`update public.chats set title='old-worker-commit' where id='fixture-chat'`;
          opened.resolve();
          await drain.promise;
        });
        let run: ReturnType<typeof launchMigration> | undefined;
        try {
          await Promise.race([
            opened.promise,
            oldTransaction.then(() => {
              throw new Error("Old transaction closed prematurely");
            }),
          ]);
          run = launchMigration(database, {
            lock_timeout: "0",
            statement_timeout: "0",
            idle_in_transaction_session_timeout: "0",
          });
          const pollUntil = performance.now() + 4_000;
          let waiting = false;
          while (performance.now() < pollUntil && run.proc.exitCode === null) {
            const locks =
              await sql`select a.query from pg_locks l join pg_stat_activity a on a.pid=l.pid join pg_class c on c.oid=l.relation where a.application_name=${run.app} and c.relname='chats' and not l.granted and l.mode='ShareRowExclusiveLock'`;
            if (locks.some((row) => row.query.includes("FOREIGN KEY"))) {
              waiting = true;
              break;
            }
            await Bun.sleep(20);
          }
          expect(waiting).toBe(true);
          const failed = await run.result;
          expect(failed.exit).toBe(1);
          expect(failed.stderr).toContain("55P03");
          expect(failed.elapsed).toBeGreaterThan(4_000);
          expect(failed.elapsed).toBeLessThan(15_000);
          expect(await journalRows(sql)).toEqual(beforeRows);
          expect(await catalog(sql)).toEqual(beforeCatalog);
          expect(
            (
              await sql`select title from public.chats where id='fixture-chat'`
            )[0]?.title,
          ).toBe("fixture");
        } finally {
          if (run && run.proc.exitCode === null) run.proc.kill();
          await run?.result;
          drain.resolve();
          await oldTransaction;
        }
        expect((await old`select pg_backend_pid() as pid`)[0]?.pid).toBe(
          oldPid,
        );
        expect(
          (await old`select title from public.chats where id='fixture-chat'`)[0]
            ?.title,
        ).toBe("old-worker-commit");
        await old`update public.chats set title='old-worker-before-retry' where id='fixture-chat'`;
        const retry = await launchMigration(database).result;
        expect(retry.exit).toBe(0);
        expect(await journalRows(sql)).toEqual(expectedRows());
        expect(
          (await old`select title from public.chats where id='fixture-chat'`)[0]
            ?.title,
        ).toBe("old-worker-before-retry");
        await old`update public.chats set title='old-worker-after-retry' where id='fixture-chat'`;
        expect(
          (await old`select title from public.chats where id='fixture-chat'`)[0]
            ?.title,
        ).toBe("old-worker-after-retry");
      });
    },
    60_000,
  );
}

test.skipIf(!usablePort)(
  "bounded actual migration pins public despite wrong URL and database-default search path",
  async () => {
    await withDatabase(async (sql, _old, database, admin) => {
      await applyPrefix(sql, "0112_auto_decision_observations");
      await seedChat(sql);
      await sql`create schema fixture_wrong`;
      await sql`create table fixture_wrong.users(id text primary key)`;
      await sql`create table fixture_wrong.chat_messages(id text primary key)`;
      await admin`alter database ${admin(database)} set search_path to fixture_wrong, public`;
      const fresh = postgres({ ...options, database });
      try {
        expect(
          (await fresh`select current_schema() as schema`)[0]?.schema,
        ).toBe("fixture_wrong");
      } finally {
        await fresh.end({ timeout: 5 });
      }
      const beforeRows = await journalRows(sql);
      for (const key of ["options", "OPTIONS"]) {
        const rejected = await launchMigration(database, {
          [key]: "-c search_path=fixture_wrong,public -c lock_timeout=0",
        }).result;
        expect(rejected.exit).toBe(1);
        expect(rejected.stderr).toContain(
          "Invalid bounded release migration connection",
        );
        expect(await journalRows(sql)).toEqual(beforeRows);
      }
      const applied = await launchMigration(database, {
        search_path: "fixture_wrong,public",
        SEARCH_PATH: "fixture_wrong",
        LOCK_TIMEOUT: "0",
      }).result;
      expect(applied.exit).toBe(0);
      expect(await journalRows(sql)).toEqual(expectedRows());
      const [locations] =
        await sql`select to_regclass('public.auto_decision_observations') is not null as observations, to_regclass('public.chat_segment_handoff_intents') is not null as handoff, to_regclass('fixture_wrong.auto_decision_observations') is null as no_wrong_observations, to_regclass('fixture_wrong.chat_segment_handoff_intents') is null as no_wrong_handoff`;
      expect(locations).toEqual({
        observations: true,
        handoff: true,
        no_wrong_observations: true,
        no_wrong_handoff: true,
      });
      await withDatabase(async (freshSql) => {
        await migrate(drizzle(freshSql), { migrationsFolder: migrations });
        expect(await catalog(sql)).toEqual(await catalog(freshSql));
      });
    });
  },
  60_000,
);

test.skipIf(!usablePort)(
  "bounded actual migration refuses missing or empty journal and missing public schema",
  async () => {
    await withDatabase(async (sql, _old, database) => {
      expect((await launchMigration(database).result).exit).toBe(1);
      expect(
        (
          await sql`select to_regclass('drizzle.__drizzle_migrations') is null as missing`
        )[0]?.missing,
      ).toBe(true);
      await sql`create schema drizzle`;
      await sql`create table drizzle.__drizzle_migrations(id serial primary key,hash text not null,created_at bigint)`;
      await sql`create table public.accounts(id text primary key)`;
      expect((await launchMigration(database).result).exit).toBe(1);
      expect(await journalRows(sql)).toEqual([]);
      await sql`drop table public.accounts`;
      await sql`drop schema public`;
      await sql`insert into drizzle.__drizzle_migrations(hash,created_at) values('synthetic-old',1)`;
      const before = await journalRows(sql);
      const result = await launchMigration(database).result;
      expect(result.exit).toBe(1);
      expect(result.stderr).toContain("verification_failed");
      expect(await journalRows(sql)).toEqual(before);
      expect(
        (
          await sql`select exists(select 1 from pg_catalog.pg_namespace where nspname='public') as present`
        )[0]?.present,
      ).toBe(false);
    });
  },
  30_000,
);
