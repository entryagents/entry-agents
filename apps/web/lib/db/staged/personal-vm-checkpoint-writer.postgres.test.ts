import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import postgres from "postgres";
import {
  personalArchiveKey,
  selectPersonalRestoreFromRegistry,
  type PersonalArchivePointer,
} from "@/lib/sandbox/personal-vm-restore-intent";
import { readStagedPersonalRestoreBinding } from "./personal-vm-registry-reader";
import { publishStagedPersonalCheckpoint } from "./personal-vm-checkpoint-writer";

const port = Number(process.env.PERSONAL_VM_REGISTRY_TEST_PORT);
const digest = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const ownerId = "owner-A";
const scope = { kind: "chat" as const, id: "chat-A" };
const binding = {
  ownerId,
  chatId: scope.id,
  scope,
  leaseGeneration: "lease-1",
  workspaceGeneration: "root-1",
};

test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "independent local bytes receipt and checkpoint CAS preserve the old canonical head on failures",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "entry-personal-checkpoint-"));
    const database = `personal_checkpoint_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
    const options = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      password: "",
      max: 1,
      connect_timeout: 3,
    };
    const admin = postgres({ ...options, database: "postgres" });
    const db = postgres({ ...options, database });
    const verifier = postgres({ ...options, database });
    const otherWriter = postgres({ ...options, database });
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      await db.unsafe(
        await readFile(
          new URL("personal-vm-registry.sql", import.meta.url),
          "utf8",
        ),
      );
      for (const sql of [db, verifier, otherWriter])
        await sql`set statement_timeout='10s'`;
      await db`insert into entry_personal_vm_draft.leases values
        ('owner-A','lease-1','provider-test','machine-1',${digest("create")},'active')`;
      await db`insert into entry_personal_vm_draft.workspaces values
        ('owner-A','chat','chat-A','root-1','lease-1','new')`;
      await db`insert into entry_personal_vm_draft.chat_bindings values
        ('owner-A','chat-A','chat','chat-A','root-1','lease-1',true)`;

      const stage = async (
        writeId: string,
        sourceGeneration = "root-1",
        selectedScope: PersonalArchivePointer["scope"] = scope,
      ) => {
        const payload = gzipSync(
          Buffer.from(`synthetic archive payload ${writeId}`),
        );
        const path = join(dir, `${writeId}.tar.gz`);
        await writeFile(path, payload);
        const base = {
          ownerId,
          scope: selectedScope,
          sourceGeneration,
          writeId,
        };
        const pointer: PersonalArchivePointer = {
          ...base,
          key: personalArchiveKey(base)!,
          bytes: payload.byteLength,
          sha256: digest(payload),
        };
        await db`insert into entry_personal_vm_draft.archives values
          (${ownerId},${selectedScope.kind},${selectedScope.id},${sourceGeneration},${writeId},${pointer.key},${pointer.bytes},${pointer.sha256})`;
        return { path, pointer, payload };
      };
      // This synthetic verifier separately reads local bytes. It never
      // trusts the caller's checksum alone, and it is not an R2 verifier.
      const verify = async (path: string, pointer: PersonalArchivePointer) => {
        const actual = await readFile(path);
        if (
          pointer.key !== personalArchiveKey(pointer) ||
          actual.byteLength !== pointer.bytes ||
          digest(actual) !== pointer.sha256
        )
          return false;
        await verifier`insert into entry_personal_vm_draft.archive_verifications values
          (${pointer.ownerId},${pointer.scope.kind},${pointer.scope.id},${pointer.sourceGeneration},${pointer.writeId},
          ${pointer.key},${pointer.bytes},${pointer.sha256},${digest(JSON.stringify(pointer))},now())`;
        return true;
      };
      const head = async (root = "root-1") =>
        (
          await db`select source_generation,write_id,revision::int as revision from entry_personal_vm_draft.workspace_heads where owner_id='owner-A' and scope_kind='chat' and scope_id='chat-A' and workspace_generation=${root}`
        )[0] ?? null;
      const publish = (
        candidate: PersonalArchivePointer,
        expectedHead: {
          sourceGeneration: string;
          writeId: string;
          revision: number;
        } | null,
        active: Parameters<
          typeof publishStagedPersonalCheckpoint
        >[1]["binding"] = binding,
        sql = db,
      ) =>
        sql.begin((tx) =>
          publishStagedPersonalCheckpoint(tx, {
            binding: active,
            expectedHead,
            candidate,
          }),
        );
      const first = await stage("first");
      expect(await publish(first.pointer, null)).toBe("blocked");
      expect(await head()).toBeNull();
      expect(await verify(first.path, first.pointer)).toBe(true);
      // Simulate worker failure after local publication, before commit.
      await expect(
        db.begin(async (tx) => {
          expect(
            await publishStagedPersonalCheckpoint(tx, {
              binding,
              expectedHead: null,
              candidate: first.pointer,
            }),
          ).toBe("published");
          throw new Error("interrupted transaction");
        }),
      ).rejects.toThrow("interrupted transaction");
      expect(await head()).toBeNull();
      expect(
        (
          await db`select state from entry_personal_vm_draft.workspaces where workspace_generation='root-1'`
        )[0]?.state,
      ).toBe("new");
      expect(await publish(first.pointer, null)).toBe("published");
      const prior = {
        sourceGeneration: "root-1",
        writeId: "first",
        revision: 1,
      };
      expect(await head()).toEqual({
        source_generation: "root-1",
        write_id: "first",
        revision: 1,
      });

      const interrupted = await stage("interrupted");
      await writeFile(interrupted.path, Buffer.from("wrong partial bytes"));
      expect(await verify(interrupted.path, interrupted.pointer)).toBe(false);
      expect(await publish(interrupted.pointer, prior)).toBe("blocked");
      expect(await head()).toEqual({
        source_generation: "root-1",
        write_id: "first",
        revision: 1,
      });
      const a = await stage("concurrent-A");
      const b = await stage("concurrent-B");
      expect(await verify(a.path, a.pointer)).toBe(true);
      expect(await verify(b.path, b.pointer)).toBe(true);
      expect(
        await publish({ ...a.pointer, bytes: a.pointer.bytes + 1 }, prior),
      ).toBe("blocked");
      expect(
        await publish({ ...a.pointer, sha256: digest("wrong") }, prior),
      ).toBe("blocked");
      expect(
        await publish(
          { ...a.pointer, scope: { kind: "chat", id: "chat-B" } },
          prior,
        ),
      ).toBe("blocked");
      expect(await publish({ ...a.pointer, ownerId: "owner-B" }, prior)).toBe(
        "blocked",
      );
      const results = await Promise.all([
        publish(a.pointer, prior),
        publish(b.pointer, prior, binding, otherWriter),
      ]);
      expect(results.sort()).toEqual(["blocked", "published"]);
      const winner = await head();
      expect(["concurrent-A", "concurrent-B"]).toContain(winner?.write_id);
      expect(await publish(first.pointer, prior)).toBe("blocked");
      expect(await head()).toEqual(winner);

      // GREEN: paired revision/witness and immutable history prevent reopening
      // an earlier head, even with the exact current witness and valid bytes.
      const winningPointer =
        winner?.write_id === a.pointer.writeId ? a.pointer : b.pointer;
      const current = {
        sourceGeneration: "root-1",
        writeId: winner!.write_id,
        revision: 2,
      };
      expect(winner?.revision).toBe(2);
      expect(await publish(winningPointer, current)).toBe("blocked");
      expect(await publish(first.pointer, current)).toBe("blocked");
      expect(await publish(winningPointer, prior)).toBe("blocked");
      const fresh = await stage("fresh");
      expect(await verify(fresh.path, fresh.pointer)).toBe(true);
      expect(await publish(fresh.pointer, { ...current, revision: 1 })).toBe(
        "blocked",
      );
      expect(await publish(fresh.pointer, { ...current, revision: 3 })).toBe(
        "blocked",
      );
      expect(await head()).toEqual(winner);
      expect(
        (
          await db`select revision::int as revision,write_id from entry_personal_vm_draft.checkpoint_publications where workspace_generation='root-1' order by revision`
        ).map((row) => row.revision),
      ).toEqual([1, 2]);

      // Retired generation cannot publish even a valid verified checkpoint.
      await db.begin(async (tx) => {
        await tx`update entry_personal_vm_draft.leases set state='retired' where owner_id='owner-A' and lease_generation='lease-1'`;
        await tx`update entry_personal_vm_draft.workspaces set state='retired' where owner_id='owner-A' and workspace_generation='root-1'`;
        await tx`update entry_personal_vm_draft.chat_bindings set active=false where owner_id='owner-A' and chat_id='chat-A'`;
        await tx`insert into entry_personal_vm_draft.leases values ('owner-A','lease-2','provider-test','machine-2',${digest("create2")},'active')`;
        await tx`insert into entry_personal_vm_draft.workspaces values ('owner-A','chat','chat-A','root-2','lease-2','new')`;
        await tx`insert into entry_personal_vm_draft.chat_bindings values ('owner-A','chat-A','chat','chat-A','root-2','lease-2',true)`;
      });
      const nextBinding = {
        ...binding,
        leaseGeneration: "lease-2",
        workspaceGeneration: "root-2",
      };
      expect(
        await publish(a.pointer, {
          sourceGeneration: "root-1",
          writeId: winner!.write_id,
          revision: 2,
        }),
      ).toBe("blocked");
      expect(await publish(a.pointer, null, nextBinding)).toBe("blocked");
      expect(await head("root-2")).toBeNull();
      expect(await head()).toEqual(winner);
      const next = await stage("new-generation", "root-2");
      expect(await verify(next.path, next.pointer)).toBe(true);
      expect(await publish(next.pointer, null, nextBinding)).toBe("published");
      expect(await head("root-2")).toEqual({
        source_generation: "root-2",
        write_id: "new-generation",
        revision: 1,
      });
      expect(await head()).toEqual(winner);

      // The same personal lease now contains a separate explicitly bound
      // project root; only chats bound to that project can select its receipt.
      await db`insert into entry_personal_vm_draft.workspaces values
        ('owner-A','project','project-A','root-project','lease-2','new')`;
      await db`insert into entry_personal_vm_draft.chat_bindings values
        ('owner-A','chat-C','project','project-A','root-project','lease-2',true),
        ('owner-A','chat-D','project','project-A','root-project','lease-2',true)`;
      const project = {
        ...nextBinding,
        chatId: "chat-C",
        scope: { kind: "project" as const, id: "project-A" },
        workspaceGeneration: "root-project",
      };
      const archive = await stage(
        "project-checkpoint",
        "root-project",
        project.scope,
      );
      expect(await verify(archive.path, archive.pointer)).toBe(true);
      expect(await publish(archive.pointer, null, nextBinding)).toBe("blocked");
      expect(await publish(archive.pointer, null, project)).toBe("published");
      const select = (
        active: Parameters<
          typeof publishStagedPersonalCheckpoint
        >[1]["binding"],
      ) =>
        db.begin((tx) =>
          selectPersonalRestoreFromRegistry(
            {
              requiresSandbox: true,
              tier: "sprint",
              active,
              maxArchiveBytes: 1000,
            },
            (exact) => readStagedPersonalRestoreBinding(tx, exact),
          ),
        );
      expect(await select({ ...project, chatId: "chat-D" })).toMatchObject({
        kind: "restore",
        archive: archive.pointer,
      });
      expect(await select({ ...project, chatId: "chat-A" })).toEqual({
        kind: "blocked",
      });
      expect(await select(nextBinding)).toMatchObject({
        kind: "restore",
        archive: next.pointer,
      });
      expect(await head()).toEqual(winner);
    } finally {
      await Promise.all([
        db.end({ timeout: 1 }),
        verifier.end({ timeout: 1 }),
        otherWriter.end({ timeout: 1 }),
      ]);
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end({ timeout: 1 });
      await rm(dir, { recursive: true, force: true });
    }
  },
);
