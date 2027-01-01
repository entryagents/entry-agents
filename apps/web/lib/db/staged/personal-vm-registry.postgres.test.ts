import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { selectPersonalRestoreFromRegistry } from "@/lib/sandbox/personal-vm-restore-intent";
import { readStagedPersonalRestoreBinding } from "./personal-vm-registry-reader";

const port = Number(process.env.PERSONAL_VM_REGISTRY_TEST_PORT);
const digest = "a".repeat(64);
const otherDigest = "b".repeat(64);
const owner = "owner-A";
const active = {
  ownerId: owner,
  chatId: "chat-A",
  scope: { kind: "chat" as const, id: "chat-A" },
  leaseGeneration: "lease-new",
  workspaceGeneration: "root-new",
};
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}
function archiveKey(write: string) {
  return `personal-vm/v1/owners/${owner}/chat/chat-A/root-old/${write}.tar.gz`;
}

test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "staged personal registry exact ownership, verified head and lock fencing in disposable PostgreSQL",
  async () => {
    const name = `personal_vm_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      password: "",
      max: 1,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const reader = postgres({ ...opts, database: name });
    const writer = postgres({ ...opts, database: name });
    const observe = postgres({ ...opts, database: name });
    let created = false;
    const ddl = await readFile(
      new URL("personal-vm-registry.sql", import.meta.url),
      "utf8",
    );
    const rollback = await readFile(
      new URL("personal-vm-registry-rollback.sql", import.meta.url),
      "utf8",
    );
    try {
      await admin`create database ${admin(name)}`;
      created = true;
      await reader.unsafe(ddl);
      for (const sql of [reader, writer, observe])
        await sql`set statement_timeout='10s'`;
      await observe`insert into entry_personal_vm_draft.leases values
        ('owner-A','lease-old','provider-test','machine-old',${digest},'retired'),
        ('owner-A','lease-new','provider-test','machine-new',${digest},'active'),
        ('owner-B','lease-other','provider-test','machine-other',${digest},'active')`;
      await observe`insert into entry_personal_vm_draft.workspaces values
        ('owner-A','chat','chat-A','root-old','lease-old','retired'),
        ('owner-A','chat','chat-A','root-new','lease-new','saved'),
        ('owner-A','chat','chat-B','root-B','lease-new','new'),
        ('owner-A','project','project-A','root-project','lease-new','new'),
        ('owner-A','project','project-A','root-project-old','lease-old','retired'),
        ('owner-B','chat','chat-A','root-other','lease-other','new')`;
      await observe`insert into entry_personal_vm_draft.chat_bindings values
        ('owner-A','chat-A','chat','chat-A','root-new','lease-new',true),
        ('owner-A','chat-B','chat','chat-B','root-B','lease-new',true),
        ('owner-A','chat-C','project','project-A','root-project','lease-new',true),
        ('owner-B','chat-A','chat','chat-A','root-other','lease-other',true)`;
      for (const write of ["head-one", "head-two", "unverified"]) {
        await observe`insert into entry_personal_vm_draft.archives values
          ('owner-A','chat','chat-A','root-old',${write},${archiveKey(write)},42,${digest})`;
      }
      for (const write of ["head-one", "head-two"]) {
        await observe`insert into entry_personal_vm_draft.archive_verifications values
          ('owner-A','chat','chat-A','root-old',${write},${archiveKey(write)},42,${digest},${otherDigest},now())`;
      }
      await observe`insert into entry_personal_vm_draft.workspace_heads values
        ('owner-A','chat','chat-A','root-new','lease-new','root-old','head-one')`;
      const choose = (
        binding: Parameters<
          typeof readStagedPersonalRestoreBinding
        >[1] = active,
      ) =>
        reader.begin(async (tx) =>
          selectPersonalRestoreFromRegistry(
            {
              requiresSandbox: true,
              tier: "sprint",
              active: binding,
              maxArchiveBytes: 100,
            },
            (exact) => readStagedPersonalRestoreBinding(tx, exact),
          ),
        );
      const choice = await choose();
      expect(choice).toMatchObject({
        kind: "restore",
        binding: active,
        archive: {
          key: archiveKey("head-one"),
          writeId: "head-one",
          bytes: 42,
          sha256: digest,
        },
      });
      expect(await choose({ ...active, ownerId: "owner-B" })).toEqual({
        kind: "blocked",
      });
      expect(await choose({ ...active, leaseGeneration: "lease-old" })).toEqual(
        { kind: "blocked" },
      );
      expect(await choose({ ...active, chatId: "chat-B" })).toEqual({
        kind: "blocked",
      });
      expect(
        await choose({ ...active, workspaceGeneration: "root-old" }),
      ).toEqual({ kind: "blocked" });
      expect(
        await choose({
          ...active,
          chatId: "chat-B",
          scope: { kind: "chat", id: "chat-B" },
          workspaceGeneration: "root-B",
        }),
      ).toMatchObject({ kind: "initialize-empty" });

      // Native constraints: invalid scope, unverified checkpoint, wrong receipt,
      // second active VM/binding, cross-owner references, immutable identities.
      const reject = async (query: PromiseLike<unknown>) => {
        await expect(Promise.resolve(query)).rejects.toThrow();
      };
      await reject(
        observe`insert into entry_personal_vm_draft.leases values ('owner-A','extra','provider-test','machine-extra',${digest},'active')`,
      );
      await reject(
        observe`insert into entry_personal_vm_draft.workspaces values ('owner-B','chat','chat-B','root-bad','lease-new','new')`,
      );
      await reject(
        observe`insert into entry_personal_vm_draft.chat_bindings values ('owner-A','chat-X','chat','chat-A','root-new','lease-new',true)`,
      );
      await reject(
        observe`insert into entry_personal_vm_draft.chat_bindings values ('owner-A','chat-A','project','project-A','root-project','lease-new',true)`,
      );
      await reject(
        observe`insert into entry_personal_vm_draft.archives values ('owner-A','chat','chat-A','root-old','bad','legacy/latest',42,${digest})`,
      );
      await reject(
        observe`insert into entry_personal_vm_draft.archive_verifications values ('owner-A','chat','chat-A','root-old','unverified',${archiveKey("unverified")},42,${otherDigest},${digest},now())`,
      );
      await reject(
        observe`update entry_personal_vm_draft.workspace_heads set write_id='unverified',revision=revision+1 where owner_id='owner-A'`,
      );
      await reject(
        observe`update entry_personal_vm_draft.workspace_heads set write_id='head-two' where owner_id='owner-A'`,
      );
      await reject(
        observe`update entry_personal_vm_draft.workspace_heads set revision=revision+1 where owner_id='owner-A'`,
      );
      await reject(
        observe`update entry_personal_vm_draft.workspace_heads set write_id='head-two',revision=revision+2 where owner_id='owner-A'`,
      );
      await reject(
        observe`delete from entry_personal_vm_draft.checkpoint_publications where owner_id='owner-A'`,
      );
      await reject(
        observe`update entry_personal_vm_draft.archives set digest=${otherDigest} where write_id='head-one'`,
      );
      await reject(
        observe`delete from entry_personal_vm_draft.archive_verifications where write_id='head-two'`,
      );
      await reject(
        observe`update entry_personal_vm_draft.leases set machine_id='changed' where owner_id='owner-A' and lease_generation='lease-new'`,
      );
      await reject(
        observe`update entry_personal_vm_draft.workspaces set scope_id='changed' where owner_id='owner-A' and workspace_generation='root-new'`,
      );
      await reject(
        observe`update entry_personal_vm_draft.chat_bindings set chat_id='changed' where owner_id='owner-A' and chat_id='chat-A'`,
      );

      // A real canonical-head update acquires the locked workspace. The second
      // read in the same transaction sees the committed previous head, and
      // subsequent transactions see the new verified head only after release.
      const [{ pid: readerPid }] = await reader`select pg_backend_pid() as pid`;
      const [{ pid: writerPid }] = await writer`select pg_backend_pid() as pid`;
      const locked = gate();
      const done = gate();
      const readTxn = reader.begin(async (tx) => {
        const read = () => readStagedPersonalRestoreBinding(tx, active);
        expect((await read())[0]?.canonicalHead?.writeId).toBe("head-one");
        locked.release();
        await done.wait;
        expect((await read())[0]?.canonicalHead?.writeId).toBe("head-one");
      });
      await locked.wait;
      let change: PromiseLike<unknown> | undefined;
      try {
        change =
          writer`update entry_personal_vm_draft.workspace_heads set write_id='head-two',revision=revision+1 where owner_id='owner-A'`.execute();
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const [row] =
            await observe`select ${readerPid}::int=any(pg_blocking_pids(${writerPid}::int)) as blocked`;
          if (row?.blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(blocked).toBe(true);
      } finally {
        done.release();
        await Promise.allSettled([readTxn, change]);
      }
      await readTxn;
      await change;
      expect(await choose()).toMatchObject({
        kind: "restore",
        archive: { writeId: "head-two" },
      });
      await reject(
        observe`update entry_personal_vm_draft.workspace_heads set write_id='head-one',revision=revision+1 where owner_id='owner-A'`,
      );
      expect(
        (
          await observe`select revision::int as revision from entry_personal_vm_draft.workspace_heads where owner_id='owner-A'`
        )[0]?.revision,
      ).toBe(2);
      // First head insertion is also fenced against a concurrent empty-root
      // reader, even though there is no head row to lock yet.
      const project = {
        ...active,
        chatId: "chat-C",
        scope: { kind: "project" as const, id: "project-A" },
        workspaceGeneration: "root-project",
      };
      const projectKey =
        "personal-vm/v1/owners/owner-A/project/project-A/root-project-old/project-first.tar.gz";
      await observe`insert into entry_personal_vm_draft.archives values ('owner-A','project','project-A','root-project-old','project-first',${projectKey},42,${digest})`;
      await observe`insert into entry_personal_vm_draft.archive_verifications values ('owner-A','project','project-A','root-project-old','project-first',${projectKey},42,${digest},${otherDigest},now())`;
      const proveBlocked = async (
        readBinding: Parameters<typeof readStagedPersonalRestoreBinding>[1],
        expected: string | null,
        mutate: () => PromiseLike<unknown>,
      ) => {
        const entered = gate();
        const proceed = gate();
        const read = reader.begin(async (tx) => {
          expect(
            (await readStagedPersonalRestoreBinding(tx, readBinding))[0]
              ?.canonicalHead?.writeId ?? null,
          ).toBe(expected);
          entered.release();
          await proceed.wait;
          expect(
            (await readStagedPersonalRestoreBinding(tx, readBinding))[0]
              ?.canonicalHead?.writeId ?? null,
          ).toBe(expected);
        });
        let pending: PromiseLike<unknown> | undefined;
        try {
          await Promise.race([
            entered.wait,
            read.then(() => {
              throw new Error("reader completed before lock gate");
            }),
          ]);
          pending = mutate();
          let isBlocked = false;
          for (let attempt = 0; attempt < 100; attempt++) {
            const [row] =
              await observe`select ${readerPid}::int=any(pg_blocking_pids(${writerPid}::int)) as blocked`;
            if (row?.blocked) {
              isBlocked = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(isBlocked).toBe(true);
        } finally {
          proceed.release();
          await Promise.allSettled([read, pending]);
        }
        await read;
        await pending;
      };
      expect(await choose(project)).toMatchObject({ kind: "initialize-empty" });
      await proveBlocked(project, null, () =>
        writer.begin(async (tx) => {
          await tx`insert into entry_personal_vm_draft.workspace_heads values ('owner-A','project','project-A','root-project','lease-new','root-project-old','project-first')`;
          await tx`update entry_personal_vm_draft.workspaces set state='saved' where owner_id='owner-A' and workspace_generation='root-project'`;
        }),
      );
      expect(await choose(project)).toMatchObject({
        kind: "restore",
        archive: { key: projectKey },
      });
      // A new logical project can have only one current root, even when
      // two separate chats race to create it. Prove the native unique-index
      // contention, then attach both chats to the exact winning generation.
      const firstRoot = gate();
      const commitRoot = gate();
      const firstProject = reader.begin(async (tx) => {
        await tx`insert into entry_personal_vm_draft.workspaces values
          ('owner-A','project','racing-project','racing-root-A','lease-new','new')`;
        firstRoot.release();
        await commitRoot.wait;
      });
      let rival: Promise<unknown> | undefined;
      try {
        await Promise.race([
          firstRoot.wait,
          firstProject.then(() => {
            throw new Error("first project completed before race");
          }),
        ]);
        rival = writer`insert into entry_personal_vm_draft.workspaces values
          ('owner-A','project','racing-project','racing-root-B','lease-new','new')`.execute();
        // Bun's rejects assertion waits synchronously; attach a non-blocking
        // rejection handler now and assert the exact constraint after release.
        const rejected = rival.then(
          () => null,
          (error: unknown) => error,
        );
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const [row] =
            await observe`select ${readerPid}::int=any(pg_blocking_pids(${writerPid}::int)) as blocked`;
          if (row?.blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(blocked).toBe(true);
        commitRoot.release();
        await firstProject;
        expect(await rejected).toMatchObject({
          code: "23505",
          constraint_name: "one_current_workspace_generation",
        });
      } finally {
        commitRoot.release();
        await Promise.allSettled([firstProject, rival]);
      }
      await Promise.all([
        reader`insert into entry_personal_vm_draft.chat_bindings values
          ('owner-A','racing-chat-A','project','racing-project','racing-root-A','lease-new',true)`,
        writer`insert into entry_personal_vm_draft.chat_bindings values
          ('owner-A','racing-chat-B','project','racing-project','racing-root-A','lease-new',true)`,
      ]);
      const racing = {
        ...active,
        chatId: "racing-chat-A",
        scope: { kind: "project" as const, id: "racing-project" },
        workspaceGeneration: "racing-root-A",
      };
      const racingB = { ...racing, chatId: "racing-chat-B" };
      expect(await choose(racing)).toMatchObject({ kind: "initialize-empty" });
      expect(await choose(racingB)).toMatchObject({ kind: "initialize-empty" });
      expect(
        await choose({ ...racingB, workspaceGeneration: "racing-root-B" }),
      ).toEqual({ kind: "blocked" });

      // Equal textual IDs in different namespaces are not aliases; a private
      // chat or another project never sees the selected project generation.
      await observe`insert into entry_personal_vm_draft.workspaces values
        ('owner-A','chat','racing-project','racing-root-A','lease-new','new'),
        ('owner-A','project','other-project','racing-root-A','lease-new','new')`;
      await observe`insert into entry_personal_vm_draft.chat_bindings values
        ('owner-A','racing-project','chat','racing-project','racing-root-A','lease-new',true),
        ('owner-A','other-project-chat','project','other-project','racing-root-A','lease-new',true)`;
      expect(
        await choose({
          ...racing,
          scope: { kind: "chat", id: "racing-project" },
        }),
      ).toEqual({ kind: "blocked" });
      expect(
        await choose({
          ...racingB,
          scope: { kind: "project", id: "other-project" },
        }),
      ).toEqual({ kind: "blocked" });
      expect(
        await choose({
          ...racing,
          chatId: "racing-project",
          scope: { kind: "chat", id: "racing-project" },
        }),
      ).toMatchObject({ kind: "initialize-empty" });
      await reject(observe`insert into entry_personal_vm_draft.chat_bindings values
        ('owner-A','alias-chat','project','racing-project','racing-root-B','lease-new',true)`);

      // A controlled generation move is one transaction, including both old
      // binding retirements. A failed move restores the prior generation and
      // both old active bindings; a committed move retains their history.
      const replaceProject = (fail: boolean) =>
        writer.begin(async (tx) => {
          await tx`update entry_personal_vm_draft.workspaces set state='retired'
          where owner_id='owner-A' and scope_kind='project' and scope_id='racing-project'
            and lease_generation='lease-new' and workspace_generation='racing-root-A'`;
          await tx`update entry_personal_vm_draft.chat_bindings set active=false
          where owner_id='owner-A' and scope_kind='project' and scope_id='racing-project'
            and lease_generation='lease-new' and workspace_generation='racing-root-A'`;
          await tx`insert into entry_personal_vm_draft.workspaces values
          ('owner-A','project','racing-project','racing-root-C','lease-new','new')`;
          await tx`insert into entry_personal_vm_draft.chat_bindings values
          ('owner-A','racing-chat-A','project','racing-project','racing-root-C','lease-new',true),
          ('owner-A','racing-chat-B','project','racing-project','racing-root-C','lease-new',true)`;
          if (fail) throw new Error("forced transition rollback");
        });
      await expect(replaceProject(true)).rejects.toThrow(
        "forced transition rollback",
      );
      expect(await choose(racing)).toMatchObject({ kind: "initialize-empty" });
      expect(await choose(racingB)).toMatchObject({ kind: "initialize-empty" });
      await replaceProject(false);
      expect(await choose(racing)).toEqual({ kind: "blocked" });
      expect(await choose(racingB)).toEqual({ kind: "blocked" });
      expect(
        await choose({ ...racing, workspaceGeneration: "racing-root-C" }),
      ).toMatchObject({ kind: "initialize-empty" });
      expect(
        await choose({ ...racingB, workspaceGeneration: "racing-root-C" }),
      ).toMatchObject({ kind: "initialize-empty" });
      expect(
        Array.from(
          await observe<
            { workspace_generation: string; state: string }[]
          >`select workspace_generation,state from entry_personal_vm_draft.workspaces
        where owner_id='owner-A' and scope_kind='project' and scope_id='racing-project' and lease_generation='lease-new'
        order by workspace_generation`,
        ),
      ).toEqual([
        { workspace_generation: "racing-root-A", state: "retired" },
        { workspace_generation: "racing-root-C", state: "new" },
      ]);
      await reject(observe`update entry_personal_vm_draft.workspaces set state='new'
        where scope_kind='project' and scope_id='racing-project' and workspace_generation='racing-root-A'`);
      await reject(observe`update entry_personal_vm_draft.chat_bindings set active=true
        where scope_kind='project' and scope_id='racing-project' and workspace_generation='racing-root-A'`);

      await proveBlocked(active, "head-two", () =>
        writer`update entry_personal_vm_draft.leases set state='retiring' where owner_id='owner-A' and lease_generation='lease-new'`.execute(),
      );
      expect(await choose()).toEqual({ kind: "blocked" });
      await reader.unsafe(rollback);
      expect(
        (
          await reader`select to_regnamespace('entry_personal_vm_draft') is null as absent`
        )[0]?.absent,
      ).toBe(true);
      await reader.unsafe(ddl);
      expect(
        (
          await reader`select count(*)::int as count from entry_personal_vm_draft.leases`
        )[0]?.count,
      ).toBe(0);
      await reader.unsafe(rollback);
    } finally {
      await Promise.all([
        reader.end({ timeout: 1 }),
        writer.end({ timeout: 1 }),
        observe.end({ timeout: 1 }),
      ]);
      if (created) await admin`drop database ${admin(name)}`;
      await admin.end();
    }
  },
  60_000,
);
