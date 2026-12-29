import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { admitIngress, validateIngressStore } from "./ingress-limit";

const port = process.env.QUEUE_CONTINUITY_TEST_PORT;
const testUser = process.env.QUEUE_CONTINUITY_TEST_USER;
test.skipIf(!port || testUser !== "fixture")(
  "dedicated ingress role, concurrent admission, rollback and failure",
  async () => {
    // This harness is only for a disposable local PostgreSQL instance.
    const server = postgres({
      host: "127.0.0.1",
      port: Number(port),
      user: "fixture",
      connect_timeout: 3,
      fetch_types: false,
      prepare: false,
      password: process.env.PGPASSWORD,
      database: "postgres",
      max: 1,
    });
    await server.unsafe(
      "CREATE ROLE entry_ingress LOGIN PASSWORD 'fixture-ingress-only' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
    );
    await server.unsafe("CREATE DATABASE entry_ingress");
    await server.end({ timeout: 3 });
    const admin = postgres({
      host: "127.0.0.1",
      port: Number(port),
      user: "fixture",
      connect_timeout: 3,
      fetch_types: false,
      prepare: false,
      password: process.env.PGPASSWORD,
      database: "entry_ingress",
      max: 1,
    });
    const role = postgres({
      host: "127.0.0.1",
      port: Number(port),
      user: "entry_ingress",
      connect_timeout: 3,
      fetch_types: false,
      prepare: false,
      password: "fixture-ingress-only",
      database: "entry_ingress",
      max: 1,
    });
    const cfg = {
      origin: "https://entry.example.com",
      url: `postgres://entry_ingress:fixture-ingress-only@127.0.0.1:${port}/entry_ingress`,
      scopeKey: Buffer.from("b".repeat(64), "hex"),
    };
    try {
      await admin.unsafe("REVOKE ALL ON DATABASE entry_ingress FROM PUBLIC");
      await admin.unsafe(
        "GRANT CONNECT ON DATABASE entry_ingress TO entry_ingress",
      );
      const sql = await readFile(
        new URL("../../../../ops/selfhost/ingress-limit.sql", import.meta.url),
        "utf8",
      );
      await admin.begin(async (tx) => {
        const statements = sql
          .replace(/^--.*$/gm, "")
          .split(";")
          .map((x) => x.trim())
          .filter((x) => x && !/^(BEGIN|COMMIT)$/i.test(x));
        for (const statement of statements) await tx.unsafe(statement);
      });
      await validateIngressStore(cfg);
      const [{ seconds }] =
        await admin`select extract(second from clock_timestamp())::int as seconds`;
      if (seconds > 45) await Bun.sleep((61 - seconds) * 1000);
      const identity = { userId: "owner", sessionId: "session-1" };
      const a = await Promise.all(
        Array.from({ length: 20 }, () => admitIngress(cfg, identity, "chat")),
      );
      const b = await Promise.all(
        Array.from({ length: 10 }, () => admitIngress(cfg, identity, "chat")),
      );
      expect([...a, ...b].every((x) => x === "allowed")).toBe(true);
      expect(
        await admitIngress(
          cfg,
          { ...identity, sessionId: "session-2" },
          "chat",
        ),
      ).toBe("limited");
      expect(
        await admitIngress(
          cfg,
          { userId: "other", sessionId: "session-1" },
          "chat",
        ),
      ).toBe("allowed");
      const rows =
        await admin`select request_count from entry_ingress.request_limits order by request_count`;
      expect(rows.map((r) => r.request_count)).toEqual([1, 1, 1, 30, 30, 30]);
      let denied = false;
      try {
        await role`delete from entry_ingress.request_limits`;
      } catch {
        denied = true;
      }
      expect(denied).toBe(true);
      denied = false;
      try {
        await role`create table entry_ingress.unexpected(id int)`;
      } catch {
        denied = true;
      }
      expect(denied).toBe(true);
      await admin`grant delete on entry_ingress.request_limits to entry_ingress`;
      await expect(validateIngressStore(cfg)).rejects.toThrow();
      await admin`revoke delete on entry_ingress.request_limits from entry_ingress`;
      await validateIngressStore(cfg);
      await admin`revoke insert on entry_ingress.request_limits from entry_ingress`;
      expect(await admitIngress(cfg, identity, "generate_title")).toBe(
        "unavailable",
      );
    } finally {
      await role.end({ timeout: 3 });
      await admin.end({ timeout: 3 });
    }
  },
  120000,
);
