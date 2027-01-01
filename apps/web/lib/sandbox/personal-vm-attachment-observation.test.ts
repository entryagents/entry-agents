import assert from "node:assert/strict";
import test from "node:test";
import {
  observePersonalAttachment,
  personalAttachmentCapability,
  samePersonalAttachmentObservation,
  type AttachmentRow,
} from "./personal-vm-attachment-observation.ts";
import { personalArchiveKey } from "./personal-vm-restore-intent.ts";

const scope = { kind: "chat", id: "chat-a" } as const;
const binding = {
  ownerId: "owner-a",
  chatId: "chat-a",
  scope,
  leaseGeneration: "lease-a",
  workspaceGeneration: "gen-a",
};
const identity = {
  ownerId: binding.ownerId,
  scope,
  sourceGeneration: "gen-old",
  writeId: "write-a",
};
const archive = {
  ...identity,
  key: personalArchiveKey(identity)!,
  bytes: 123,
  sha256: "a".repeat(64),
};
const row: AttachmentRow = {
  registry: {
    binding,
    workspaceState: "saved",
    attachedEvidence: null,
    canonicalHead: {
      sourceGeneration: archive.sourceGeneration,
      writeId: archive.writeId,
      revision: 2,
    },
    saved: archive,
    verifiedArchive: archive,
  },
  physical: {
    providerAccount: "account-a",
    machineId: "machine-a",
    createReceiptSha: "b".repeat(64),
  },
};
const input = {
  active: binding,
  requiresSandbox: true,
  tier: "sprint" as const,
  maxArchiveBytes: 1024,
};

test("no demand or higher plan cannot read registry", async () => {
  let reads = 0;
  const read = async () => {
    reads++;
    return [row];
  };
  for (const variation of [
    { ...input, requiresSandbox: false },
    { ...input, tier: "scale" as const },
  ]) {
    assert.equal(await observePersonalAttachment(variation, read), null);
  }
  assert.equal(reads, 0);
});

test("exact binding and physical observation with immutable scoped root", async () => {
  const result = await observePersonalAttachment(input, async (received) => {
    assert.deepEqual(received, binding);
    assert.ok(Object.isFrozen(received));
    return [row];
  });
  assert.ok(result);
  assert.equal(
    result.root,
    "/entry-personal-vm/v1/owner-a/lease-a/chat/chat-a/gen-a",
  );
  assert.deepEqual(result.checkpoint?.archive, archive);
  assert.ok(Object.isFrozen(result.physical));
  assert.equal(personalAttachmentCapability().allowAttach, false);
  assert.ok(samePersonalAttachmentObservation(result, result));
  assert.ok(!samePersonalAttachmentObservation(result, null));
});

test("all identity, archive, revision and root mutations reject stale match", async () => {
  const expected = await observePersonalAttachment(input, async () => [row]);
  assert.ok(expected);
  const changes = [
    { ...expected, root: "/workspace" },
    ...["ownerId", "chatId", "leaseGeneration", "workspaceGeneration"].map(
      (key) => ({
        ...expected,
        binding: { ...expected.binding, [key]: "other" },
      }),
    ),
    {
      ...expected,
      binding: {
        ...expected.binding,
        scope: { kind: "project" as const, id: "chat-a" },
      },
    },
    ...["providerAccount", "machineId", "createReceiptSha"].map((key) => ({
      ...expected,
      physical: { ...expected.physical, [key]: "other" },
    })),
    { ...expected, checkpoint: null },
    ...["revision", "sourceGeneration", "writeId"].map((key) => ({
      ...expected,
      checkpoint: {
        ...expected.checkpoint!,
        head: { ...expected.checkpoint!.head, [key]: "other" },
      },
    })),
    ...["ownerId", "sourceGeneration", "writeId", "key", "bytes", "sha256"].map(
      (key) => ({
        ...expected,
        checkpoint: {
          ...expected.checkpoint!,
          archive: { ...expected.checkpoint!.archive, [key]: "other" },
        },
      }),
    ),
    {
      ...expected,
      checkpoint: {
        ...expected.checkpoint!,
        archive: {
          ...archive,
          scope: { kind: "project" as const, id: "chat-a" },
        },
      },
    },
  ];
  for (const changed of changes)
    assert.ok(!samePersonalAttachmentObservation(expected, changed));
});

test("malformed, ambiguous or missing registry evidence cannot create blank or attach", async () => {
  const variants: AttachmentRow[][] = [
    [],
    [row, row],
    [{ ...row, physical: { ...row.physical, machineId: "machine\n" } }],
    [
      {
        ...row,
        physical: { ...row.physical, createReceiptSha: "f".repeat(63) + "\n" },
      },
    ],
    [{ ...row, registry: { ...row.registry, verifiedArchive: null } }],
    [{ ...row, registry: { ...row.registry, saved: null } }],
    [{ ...row, registry: { ...row.registry, workspaceState: "new" } }],
    [
      {
        ...row,
        registry: {
          ...row.registry,
          canonicalHead: { ...row.registry.canonicalHead!, revision: 0 },
        },
      },
    ],
    [
      {
        ...row,
        registry: {
          ...row.registry,
          binding: { ...binding, ownerId: "other" },
        },
      },
    ],
    [
      {
        ...row,
        registry: { ...row.registry, binding: { ...binding, chatId: "other" } },
      },
    ],
  ];
  for (const rows of variants)
    assert.equal(
      await observePersonalAttachment(input, async () => rows),
      null,
    );
  assert.equal(
    await observePersonalAttachment(input, async () => {
      throw new Error("offline");
    }),
    null,
  );
});

test("new workspace is explicit; same project scope may share root without sharing chat evidence", async () => {
  const otherScope = { kind: "project", id: "project-a" } as const;
  const make = async (chatId: string, id = "project-a") => {
    const active = { ...binding, chatId, scope: { ...otherScope, id } };
    return observePersonalAttachment({ ...input, active }, async () => [
      {
        ...row,
        registry: {
          binding: active,
          workspaceState: "new",
          attachedEvidence: null,
          canonicalHead: null,
          saved: null,
          verifiedArchive: null,
        },
      },
    ]);
  };
  const a = await make("chat-a");
  const b = await make("chat-b");
  const c = await make("chat-b", "project-b");
  assert.ok(a && b && c);
  assert.equal(a.checkpoint, null);
  assert.equal(a.root, b.root);
  assert.notEqual(a.root, c.root);
  assert.ok(!samePersonalAttachmentObservation(a, b));
});
