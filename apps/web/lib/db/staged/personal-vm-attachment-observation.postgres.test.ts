import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import {
  observePersonalAttachment,
  personalAttachmentCapability,
  samePersonalAttachmentObservation,
} from "@/lib/sandbox/personal-vm-attachment-observation";
import { readStagedPersonalAttachment } from "./personal-vm-registry-reader";

const port = Number(process.env.PERSONAL_VM_REGISTRY_TEST_PORT);
const digest = "a".repeat(64);
const active = {
  ownerId: "fixture-owner",
  chatId: "chat-a",
  scope: { kind: "chat" as const, id: "chat-a" },
  leaseGeneration: "lease-new",
  workspaceGeneration: "root-new",
};
type Binding = Parameters<typeof readStagedPersonalAttachment>[1];
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}
test.skipIf(!Number.isInteger(port) || port < 1 || port > 65535)(
  "attachment observation is physical identity, scoped checkpoint and transaction-fenced metadata only",
  async () => {
    const database = `attachment_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
    const opts = {
      host: "127.0.0.1",
      port,
      user: "postgres",
      password: "",
      max: 1,
      connect_timeout: 3,
    };
    const admin = postgres({ ...opts, database: "postgres" });
    const reader = postgres({ ...opts, database });
    const writer = postgres({ ...opts, database });
    const observer = postgres({ ...opts, database });
    let created = false;
    try {
      await admin`create database ${admin(database)}`;
      created = true;
      await observer.unsafe(
        await readFile(
          new URL("personal-vm-registry.sql", import.meta.url),
          "utf8",
        ),
      );
      for (const sql of [reader, writer, observer])
        await sql`set statement_timeout='10s'`;
      await observer`insert into entry_personal_vm_draft.leases values
        ('fixture-owner','lease-old','fixture-provider','machine-old',${digest},'retired'),
        ('fixture-owner','lease-new','fixture-provider','machine-new',${digest},'active'),
        ('other-owner','lease-other','fixture-provider','machine-other',${digest},'active')`;
      await observer`insert into entry_personal_vm_draft.workspaces values
        ('fixture-owner','chat','chat-a','root-old','lease-old','retired'),
        ('fixture-owner','chat','chat-a','root-new','lease-new','saved'),
        ('fixture-owner','chat','chat-b','root-b','lease-new','new'),
        ('fixture-owner','project','project-a','project-root','lease-new','new'),
        ('fixture-owner','project','project-a','project-old','lease-old','retired'),
        ('other-owner','chat','chat-a','root-other','lease-other','new')`;
      await observer`insert into entry_personal_vm_draft.chat_bindings values
        ('fixture-owner','chat-a','chat','chat-a','root-new','lease-new',true),
        ('fixture-owner','chat-b','chat','chat-b','root-b','lease-new',true),
        ('fixture-owner','chat-c','project','project-a','project-root','lease-new',true),
        ('fixture-owner','chat-d','project','project-a','project-root','lease-new',true),
        ('other-owner','chat-a','chat','chat-a','root-other','lease-other',true)`;
      const insertArchive = async (
        kind: string,
        scope: string,
        source: string,
        write: string,
      ) => {
        const key = `personal-vm/v1/owners/fixture-owner/${kind}/${scope}/${source}/${write}.tar.gz`;
        await observer`insert into entry_personal_vm_draft.archives values
          ('fixture-owner',${kind},${scope},${source},${write},${key},42,${digest})`;
        await observer`insert into entry_personal_vm_draft.archive_verifications values
          ('fixture-owner',${kind},${scope},${source},${write},${key},42,${digest},${digest},now())`;
      };
      await insertArchive("chat", "chat-a", "root-old", "head-one");
      await insertArchive("chat", "chat-a", "root-old", "head-two");
      await insertArchive("project", "project-a", "project-old", "first");
      await observer`insert into entry_personal_vm_draft.workspace_heads values
        ('fixture-owner','chat','chat-a','root-new','lease-new','root-old','head-one')`;
      const read = (binding: Binding = active) =>
        reader.begin((tx) =>
          observePersonalAttachment(
            {
              requiresSandbox: true,
              tier: "sprint",
              active: binding,
              maxArchiveBytes: 100,
            },
            (exact) => readStagedPersonalAttachment(tx, exact),
          ),
        );
      const first = await read();
      expect(first).toMatchObject({
        physical: {
          providerAccount: "fixture-provider",
          machineId: "machine-new",
          createReceiptSha: digest,
        },
        binding: active,
        root: "/entry-personal-vm/v1/fixture-owner/lease-new/chat/chat-a/root-new",
        checkpoint: {
          head: {
            revision: 1,
            writeId: "head-one",
            sourceGeneration: "root-old",
          },
          archive: { writeId: "head-one" },
        },
      });
      expect(await read({ ...active, ownerId: "other-owner" })).toBeNull();
      expect(
        await read({ ...active, leaseGeneration: "lease-old" }),
      ).toBeNull();
      expect(
        await read({ ...active, workspaceGeneration: "root-old" }),
      ).toBeNull();
      expect(
        await read({
          ...active,
          chatId: "chat-b",
          scope: { kind: "chat", id: "chat-b" },
          workspaceGeneration: "root-b",
        }),
      ).toMatchObject({
        physical: { machineId: "machine-new" },
        checkpoint: null,
        root: "/entry-personal-vm/v1/fixture-owner/lease-new/chat/chat-b/root-b",
      });
      const project = {
        ...active,
        chatId: "chat-c",
        scope: { kind: "project" as const, id: "project-a" },
        workspaceGeneration: "project-root",
      };
      const otherProjectChat = { ...project, chatId: "chat-d" };
      const projectBefore = await read(project);
      const sibling = await read(otherProjectChat);
      expect(projectBefore?.root).toBe(sibling?.root);
      expect(projectBefore?.checkpoint).toBeNull();
      expect(samePersonalAttachmentObservation(projectBefore!, sibling)).toBe(
        false,
      );
      const [{ pid: readerPid }] = await reader`select pg_backend_pid() as pid`;
      const [{ pid: writerPid }] = await writer`select pg_backend_pid() as pid`;
      const checkFence = async (
        binding: Binding,
        mutate: () => PromiseLike<unknown>,
      ) => {
        const entered = gate();
        const proceed = gate();
        const reading = reader.begin(async (tx) => {
          const next = () =>
            observePersonalAttachment(
              {
                requiresSandbox: true,
                tier: "sprint",
                active: binding,
                maxArchiveBytes: 100,
              },
              (exact) => readStagedPersonalAttachment(tx, exact),
            );
          const previous = await next();
          expect(previous).not.toBeNull();
          entered.release();
          await proceed.wait;
          expect(
            samePersonalAttachmentObservation(previous!, await next()),
          ).toBe(true);
        });
        let mutation: PromiseLike<unknown> | undefined;
        try {
          await Promise.race([
            entered.wait,
            reading.then(() => {
              throw new Error("reader exited before gate");
            }),
          ]);
          mutation = mutate();
          let blocked = false;
          for (let attempt = 0; attempt < 100; attempt++) {
            const [row] =
              await observer`select ${readerPid}::int=any(pg_blocking_pids(${writerPid}::int)) as blocked`;
            if (row?.blocked) {
              blocked = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(blocked).toBe(true);
        } finally {
          proceed.release();
          await Promise.allSettled([reading, mutation]);
        }
        await reading;
        await mutation;
      };
      await checkFence(active, () =>
        writer`update entry_personal_vm_draft.workspace_heads set write_id='head-two',revision=revision+1 where owner_id='fixture-owner' and scope_kind='chat'`.execute(),
      );
      const later = await read();
      expect(later).toMatchObject({
        checkpoint: { head: { revision: 2, writeId: "head-two" } },
      });
      expect(samePersonalAttachmentObservation(first!, later)).toBe(false);
      expect(samePersonalAttachmentObservation(later!, await read())).toBe(
        true,
      );
      await checkFence(project, () =>
        writer.begin(async (tx) => {
          await tx`insert into entry_personal_vm_draft.workspace_heads values
          ('fixture-owner','project','project-a','project-root','lease-new','project-old','first')`;
          await tx`update entry_personal_vm_draft.workspaces set state='saved' where owner_id='fixture-owner' and scope_kind='project' and workspace_generation='project-root'`;
        }),
      );
      expect(await read(otherProjectChat)).toMatchObject({
        checkpoint: { head: { revision: 1, writeId: "first" } },
      });
      await checkFence(active, () =>
        writer`update entry_personal_vm_draft.leases set state='retiring' where owner_id='fixture-owner' and lease_generation='lease-new'`.execute(),
      );
      expect(await read()).toBeNull();
      expect(personalAttachmentCapability()).toEqual({
        isolatedGuestCommands: false,
        allowAttach: false,
      });
    } finally {
      await Promise.all([
        reader.end({ timeout: 1 }),
        writer.end({ timeout: 1 }),
        observer.end({ timeout: 1 }),
      ]);
      if (created) await admin`drop database ${admin(database)}`;
      await admin.end();
    }
  },
  60_000,
);
