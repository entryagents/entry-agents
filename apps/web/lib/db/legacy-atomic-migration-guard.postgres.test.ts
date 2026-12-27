import { expect, test } from "bun:test";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { shouldIgnoreLegacyMigrationError } from "./legacy-migration-reconciliation-policy";

const rawPort = process.env.QUEUE_CONTINUITY_TEST_PORT;
const parsed = rawPort && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
const port = parsed > 0 && parsed <= 65535 ? parsed : 0;
const user = process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres";
const migrations = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const web = join(dirname(fileURLToPath(import.meta.url)), "../..");

test.skipIf(!port)(
  "actual 0108 legacy reconciliation fails closed on rolled-back atomic DO and can resume normally",
  async () => {
    const database = `entry_legacy_atomic_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user,
      max: 1,
      connect_timeout: 3,
      idle_timeout: 0,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    let observer: ReturnType<typeof postgres> | undefined;
    let isolated: string | undefined;
    let created = false;
    try {
      const journal = JSON.parse(
        readFileSync(join(migrations, "meta/_journal.json"), "utf8"),
      ) as { entries: { tag: string; when: number }[] };
      const byWhen = new Map(journal.entries.map((e) => [e.when, e.tag]));
      const files = readMigrationFiles({ migrationsFolder: migrations });
      const image = files.find(
        (file) =>
          byWhen.get(file.folderMillis) === "0108_image_generation_attempts",
      )!;
      const prior = files.filter(
        (file) => file.folderMillis < image.folderMillis,
      );
      await admin`create database ${admin(database)}`;
      created = true;
      observer = postgres({ ...opts, database });
      // Existing legacy database with exact schema, but deliberately no
      // recorded migrations. This matches actual runner's accounts-table gate.
      for (const file of prior)
        for (const stmt of file.sql)
          if (stmt.trim()) await observer.unsafe(stmt);
      await observer`insert into users(id,username,credit_balance_cents) values ('fixture','fixture',4)`;
      await observer.unsafe(
        "create index image_attempts_owner_status_idx on public.users(id)",
      );
      let error: unknown;
      try {
        await observer.unsafe(image.sql[0]!);
      } catch (caught) {
        error = caught;
      }
      expect((error as { code?: string })?.code).toBe("42P07");
      expect(shouldIgnoreLegacyMigrationError("42P07", image.sql)).toBe(false);
      const [rolledBack] =
        await observer`select to_regclass('public.image_generation_attempts') is null missing`;
      expect(rolledBack).toEqual({ missing: true });
      const node = Bun.which("node");
      if (!node) throw new Error("Node executable unavailable");
      const localUrl = `postgresql://${encodeURIComponent(user)}@127.0.0.1:${port}/${database}?sslmode=disable`;
      // Isolate just the unchanged atomic migration in the runner's actual
      // relative migration folder. Full historical legacy replay has a
      // preexisting earlier undefined-index failure (42704) on this exact
      // prefix; do not change its skip policy or conflate that with 0108.
      isolated = await mkdtemp(join(web, "../../../legacy-atomic-runner-"));
      const isolatedFolder = join(isolated, "lib/db/migrations");
      await mkdir(join(isolatedFolder, "meta"), { recursive: true });
      const originalJournal = JSON.parse(
        readFileSync(join(migrations, "meta/_journal.json"), "utf8"),
      );
      const imageEntry = originalJournal.entries.find(
        (entry: { tag: string }) =>
          entry.tag === "0108_image_generation_attempts",
      );
      await writeFile(
        join(isolatedFolder, "meta/_journal.json"),
        JSON.stringify({ ...originalJournal, entries: [imageEntry] }),
      );
      await writeFile(
        join(isolatedFolder, "0108_image_generation_attempts.sql"),
        readFileSync(join(migrations, "0108_image_generation_attempts.sql")),
      );
      const runActual = async () => {
        const proc = Bun.spawn([node, join(web, "lib/db/migrate.ts")], {
          cwd: isolated,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "/tmp",
            POSTGRES_URL: localUrl,
            VERCEL_ENV: "production",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exit] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { stdout, stderr, exit };
      };
      const blocked = await runActual();
      expect(blocked.exit).toBe(1);
      expect(blocked.stdout).toContain(
        "Detected existing schema without migration history",
      );
      // A prior migration failure is not evidence of this fix. Require the
      // actual conflicting index diagnostic, no ignored/recorded image DDL.
      expect(blocked.stderr).toContain("image_attempts_owner_status_idx");
      const [absent] =
        await observer`select count(*)::int n from drizzle.__drizzle_migrations where created_at=${image.folderMillis}`;
      expect(absent).toEqual({ n: 0 });
      const [stillMissing] =
        await observer`select to_regclass('public.image_generation_attempts') is null missing`;
      expect(stillMissing).toEqual({ missing: true });
      await observer.unsafe(
        "drop index public.image_attempts_owner_status_idx",
      );
      const resumed = await runActual();
      expect(resumed.exit).toBe(0);
      const [recorded] =
        await observer`select count(*)::int n from drizzle.__drizzle_migrations where created_at=${image.folderMillis}`;
      expect(recorded).toEqual({ n: 1 });
      const [installed] =
        await observer`select to_regclass('public.image_generation_attempts') is not null present,(select credit_balance_cents from users where id='fixture') balance`;
      expect(installed).toEqual({ present: true, balance: 4 });
    } finally {
      if (isolated) await rm(isolated, { recursive: true, force: true });
      if (observer) await observer.end({ timeout: 2 });
      if (created) await admin`drop database ${admin(database)} with (force)`;
      await admin.end({ timeout: 2 });
    }
  },
  90000,
);
