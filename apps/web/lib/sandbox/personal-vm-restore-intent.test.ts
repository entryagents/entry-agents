import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  personalArchiveKey,
  selectPersonalRestoreIntent,
  selectPersonalRestoreFromRegistry,
  type PersonalRestoreRegistryRow,
  type PersonalArchivePointer,
  type PersonalWorkspaceScope,
} from "./personal-vm-restore-intent.ts";

type Selection = Parameters<typeof selectPersonalRestoreIntent>[0];

function scenario(inputScope?: PersonalWorkspaceScope): Selection {
  const scope = inputScope ?? { kind: "chat", id: "chat-A" };
  const binding = {
    ownerId: "owner-A",
    chatId: "chat-A",
    scope,
    leaseGeneration: "lease-next",
    workspaceGeneration: "workspace-next",
  };
  const archive = {
    ownerId: binding.ownerId,
    scope,
    sourceGeneration: "workspace-old",
    writeId: "archive-one",
    bytes: 42,
    sha256: "a".repeat(64),
  };
  return {
    requiresSandbox: true,
    tier: "sprint",
    active: binding,
    selected: { ...binding },
    workspaceState: "saved",
    attachedEvidence: null,
    expectedSourceGeneration: archive.sourceGeneration,
    expectedWriteId: archive.writeId,
    saved: { ...archive, key: personalArchiveKey(archive)! },
    maxArchiveBytes: 100,
  };
}

test("a text-only turn never reads stale metadata or archive pointers", () => {
  const request = { requiresSandbox: false };
  Object.defineProperties(request, {
    active: {
      get() {
        throw new Error("metadata accessed");
      },
    },
    saved: {
      get() {
        throw new Error("R2 pointer accessed");
      },
    },
    selected: {
      get() {
        throw new Error("registry accessed");
      },
    },
  });
  assert.deepEqual(selectPersonalRestoreIntent(request as Selection), {
    kind: "no-demand",
  });
});

test("malformed registry demand, tier and binding values fail closed", () => {
  const base = scenario();
  for (const requiresSandbox of ["false", "true", 0, 1, null, undefined, {}]) {
    assert.deepEqual(
      selectPersonalRestoreIntent({
        ...base,
        requiresSandbox,
      } as unknown as Selection),
      { kind: "blocked" },
    );
  }
  for (const tier of [null, undefined, "unknown", "Free", {}, 0]) {
    assert.deepEqual(
      selectPersonalRestoreIntent({
        ...base,
        tier,
      } as unknown as Selection),
      { kind: "blocked" },
    );
  }
  for (const binding of [
    null,
    undefined,
    "",
    [],
    {},
    1,
    { ...base.active, scope: null },
  ]) {
    for (const field of ["active", "selected"] as const) {
      assert.deepEqual(
        selectPersonalRestoreIntent({
          ...base,
          [field]: binding,
        } as unknown as Selection),
        { kind: "blocked" },
      );
    }
  }
});

test("Builder and Scale never enter shared-personal-VM selection", () => {
  for (const tier of ["builder", "scale"] as const) {
    assert.deepEqual(selectPersonalRestoreIntent({ ...scenario(), tier }), {
      kind: "not-shared-plan",
    });
  }
});

test("restore is exact and immutable across source and target generations", () => {
  for (const tier of ["free", "sprint"] as const) {
    const input = { ...scenario(), tier };
    const result = selectPersonalRestoreIntent(input);
    assert.equal(result.kind, "restore");
    if (result.kind !== "restore") throw new Error("expected restore");
    assert.equal(result.archive.sourceGeneration, "workspace-old");
    assert.equal(result.binding.workspaceGeneration, "workspace-next");
    assert.ok(Object.isFrozen(result.archive.scope));
    assert.ok(Object.isFrozen(result.binding.scope));
  }
});

test("same project may reuse exact attached root with independent chat binding", () => {
  const first = scenario({ kind: "project", id: "project-A" });
  const second = { ...first.active, chatId: "chat-B" };
  const evidence = {
    ownerId: first.active.ownerId,
    scope: first.active.scope,
    leaseGeneration: first.active.leaseGeneration,
    workspaceGeneration: first.active.workspaceGeneration,
  };
  const attached = {
    ...first,
    active: second,
    selected: second,
    workspaceState: "attached" as const,
    attachedEvidence: evidence,
  };
  assert.equal(selectPersonalRestoreIntent(attached).kind, "already-attached");
  assert.equal(
    selectPersonalRestoreIntent({
      ...attached,
      attachedEvidence: {
        ...evidence,
        scope: { kind: "project", id: "project-B" },
      },
    }).kind,
    "blocked",
  );
  assert.equal(
    selectPersonalRestoreIntent({ ...attached, attachedEvidence: null }).kind,
    "blocked",
  );
});

test("a saved workspace cannot silently initialize empty", () => {
  const base = scenario();
  assert.equal(
    selectPersonalRestoreIntent({ ...base, saved: null }).kind,
    "blocked",
  );
  assert.equal(
    selectPersonalRestoreIntent({ ...base, workspaceState: "new" }).kind,
    "blocked",
  );
  assert.equal(
    selectPersonalRestoreIntent({
      ...base,
      workspaceState: "new",
      saved: null,
      expectedSourceGeneration: null,
      expectedWriteId: null,
    }).kind,
    "initialize-empty",
  );
});

test("archive keys refuse ambiguous path segments", () => {
  for (const unsafe of [
    "",
    ".",
    "..",
    "owner/A",
    "owner%A",
    "owner A",
    "owneré",
    "owner\n",
    "owner\r",
    "owner\u2028",
    "owner\\A",
    "x".repeat(129),
  ]) {
    const base = scenario().saved!;
    assert.equal(personalArchiveKey({ ...base, ownerId: unsafe }), null);
    assert.equal(
      personalArchiveKey({ ...base, scope: { kind: "chat", id: unsafe } }),
      null,
    );
    assert.equal(personalArchiveKey({ ...base, writeId: unsafe }), null);
    assert.equal(
      personalArchiveKey({ ...base, sourceGeneration: unsafe }),
      null,
    );
  }
});

test("4096 adversarial identity/metadata combinations fail closed without sibling fallback", () => {
  const base = scenario();
  const pointer = base.saved!;
  const flags = 12;
  for (let mask = 0; mask < 1 << flags; mask++) {
    const changed = (i: number) => Boolean(mask & (1 << i));
    const candidate: PersonalArchivePointer = {
      ...pointer,
      ownerId: changed(0) ? "owner-B" : pointer.ownerId,
      scope: changed(1) ? { kind: "project", id: "project-B" } : pointer.scope,
      sourceGeneration: changed(2)
        ? "other-generation"
        : pointer.sourceGeneration,
      writeId: changed(3) ? "different-write" : pointer.writeId,
      bytes: changed(4) ? 101 : pointer.bytes,
      sha256: changed(5) ? "bad" : pointer.sha256,
      key: changed(6)
        ? "r2:workspaces/owner-A/sessions/chat-A/workspace.tar.gz"
        : pointer.key,
    };
    const selected = {
      ...base.selected!,
      ownerId: changed(7) ? "owner-B" : base.active.ownerId,
      chatId: changed(8) ? "chat-B" : base.active.chatId,
      leaseGeneration: changed(9) ? "lease-old" : base.active.leaseGeneration,
      workspaceGeneration: changed(10)
        ? "other-workspace"
        : base.active.workspaceGeneration,
      scope: changed(11)
        ? { kind: "chat" as const, id: "chat-B" }
        : base.active.scope,
    };
    const result = selectPersonalRestoreIntent({
      ...base,
      selected,
      saved: candidate,
    });
    assert.equal(
      result.kind,
      mask === 0 ? "restore" : "blocked",
      `mask ${mask}`,
    );
  }
});

test("non-finite and invalid sizes do not authorize a restore", () => {
  const base = scenario();
  for (const bytes of [
    0,
    -1,
    NaN,
    Infinity,
    0.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(
      selectPersonalRestoreIntent({ ...base, saved: { ...base.saved!, bytes } })
        .kind,
      "blocked",
    );
  }
});

test("real temporary files remain scoped to the selected active workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "entry-personal-restore-"));
  try {
    const chatA = scenario();
    const originalB = scenario({ kind: "project", id: "project-B" });
    const chatB = {
      ...originalB,
      active: { ...originalB.active, chatId: "chat-B" },
      selected: { ...originalB.selected!, chatId: "chat-B" },
    };
    for (const [input, contents] of [
      [chatA, "private A"],
      [chatB, "project B"],
    ] as const) {
      const path = join(root, input.saved!.key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
    }
    const opened: string[] = [];
    const readSelected = async (input: Selection) => {
      const intent = selectPersonalRestoreIntent(input);
      if (intent.kind !== "restore") return null;
      opened.push(intent.archive.key);
      return readFile(join(root, intent.archive.key), "utf8");
    };
    assert.equal(await readSelected(chatA), "private A");
    assert.equal(await readSelected({ ...chatA, saved: chatB.saved }), null);
    assert.equal(
      await readSelected({ ...chatA, requiresSandbox: false }),
      null,
    );
    assert.equal(await readSelected(chatB), "project B");
    assert.deepEqual(opened, [chatA.saved!.key, chatB.saved!.key]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("trailing line breaks and untyped digest values are not canonical", () => {
  const base = scenario();
  for (const sha256 of [
    "a".repeat(64) + "\n",
    "a".repeat(64) + "\r",
    "A".repeat(64),
    "a".repeat(63),
  ]) {
    assert.equal(
      selectPersonalRestoreIntent({
        ...base,
        saved: { ...base.saved!, sha256 },
      }).kind,
      "blocked",
    );
  }
});

test("a valid key for an older checkpoint in the same scope is not the current head", () => {
  const base = scenario();
  const older = { ...base.saved!, writeId: "archive-older" };
  assert.equal(
    selectPersonalRestoreIntent({
      ...base,
      saved: { ...older, key: personalArchiveKey(older)! },
    }).kind,
    "blocked",
  );
});

function registryRow(s: Selection): PersonalRestoreRegistryRow {
  return {
    binding: s.active,
    workspaceState: s.workspaceState,
    attachedEvidence: s.attachedEvidence,
    canonicalHead:
      s.expectedSourceGeneration && s.expectedWriteId
        ? {
            sourceGeneration: s.expectedSourceGeneration,
            writeId: s.expectedWriteId,
            revision: 1,
          }
        : null,
    saved: s.saved,
    verifiedArchive: s.saved ? { ...s.saved } : null,
  };
}

test("registry bridge gates demand and higher tiers before any binding or registry inspection", async () => {
  const read = async () => {
    throw new Error("registry unexpectedly accessed");
  };
  const noDemand = { requiresSandbox: false };
  Object.defineProperty(noDemand, "active", {
    get() {
      throw new Error("binding unexpectedly accessed");
    },
  });
  assert.deepEqual(
    await selectPersonalRestoreFromRegistry(noDemand as Selection, read),
    { kind: "no-demand" },
  );
  for (const tier of ["builder", "scale"] as const) {
    const higher = { requiresSandbox: true, tier };
    Object.defineProperty(higher, "active", {
      get() {
        throw new Error("binding unexpectedly accessed");
      },
    });
    assert.deepEqual(
      await selectPersonalRestoreFromRegistry(higher as Selection, read),
      { kind: "not-shared-plan" },
    );
  }
});

test("registry bridge selects exactly one bound head, never another private chat or project", async () => {
  const privateChat = scenario();
  const project = scenario({ kind: "project", id: "project-A" });
  const sibling = {
    ...project,
    active: { ...project.active, chatId: "chat-B" },
  };
  const otherProject = scenario({ kind: "project", id: "project-B" });
  const rows = [privateChat, project, sibling, otherProject].map(registryRow);
  for (const s of [privateChat, project, sibling, otherProject]) {
    const inspected: unknown[] = [];
    const intent = await selectPersonalRestoreFromRegistry(
      s,
      async (binding) => {
        inspected.push(binding);
        assert.deepEqual(binding, s.active);
        assert.ok(Object.isFrozen(binding));
        assert.ok(Object.isFrozen(binding.scope));
        // This is a synthetic stand-in for the exact locked registry SELECT.
        return rows.filter(
          (row) =>
            row.binding.ownerId === binding.ownerId &&
            row.binding.chatId === binding.chatId &&
            row.binding.scope.kind === binding.scope.kind &&
            row.binding.scope.id === binding.scope.id &&
            row.binding.leaseGeneration === binding.leaseGeneration &&
            row.binding.workspaceGeneration === binding.workspaceGeneration,
        );
      },
    );
    assert.equal(inspected.length, 1);
    assert.equal(intent.kind, "restore");
    if (intent.kind !== "restore") throw new Error("Expected restore");
    assert.deepEqual(intent.binding, s.active);
    assert.deepEqual(intent.archive, s.saved);
  }
});

test("registry bridge blocks missing, duplicate, unverified, stale, and mismatched canonical checkpoints without fallback", async () => {
  const s = scenario();
  const row = registryRow(s);
  const pointer = row.saved!;
  const other = scenario({ kind: "project", id: "other-project" });
  const attacks: readonly PersonalRestoreRegistryRow[][] = [
    [],
    [row, row],
    [registryRow(other)],
    [{ ...row, binding: { ...row.binding, ownerId: "other" } }],
    [{ ...row, binding: { ...row.binding, leaseGeneration: "stale" } }],
    [{ ...row, binding: { ...row.binding, workspaceGeneration: "stale" } }],
    [{ ...row, canonicalHead: null }],
    [{ ...row, canonicalHead: { ...row.canonicalHead!, revision: 0 } }],
    [
      {
        ...row,
        canonicalHead: {
          ...row.canonicalHead!,
          revision: Number.MAX_SAFE_INTEGER + 1,
        },
      },
    ],
    [
      {
        ...row,
        canonicalHead: {
          sourceGeneration: "old",
          writeId: "wrong",
          revision: 1,
        },
      },
    ],
    [{ ...row, verifiedArchive: null }],
    [{ ...row, verifiedArchive: { ...pointer, sha256: "b".repeat(64) } }],
    [{ ...row, verifiedArchive: { ...pointer, bytes: pointer.bytes + 1 } }],
    [{ ...row, verifiedArchive: { ...pointer, ownerId: "other" } }],
    [
      {
        ...row,
        verifiedArchive: {
          ...pointer,
          scope: { kind: "project", id: "other" },
        },
      },
    ],
    [{ ...row, saved: null }],
    [
      {
        ...row,
        saved: { ...pointer, key: "legacy/session/latest.tar.gz" },
        verifiedArchive: { ...pointer, key: "legacy/session/latest.tar.gz" },
      },
    ],
  ];
  for (const resultRows of attacks) {
    let reads = 0;
    assert.deepEqual(
      await selectPersonalRestoreFromRegistry(s, async () => {
        reads++;
        return resultRows;
      }),
      { kind: "blocked" },
    );
    assert.equal(reads, 1);
  }
  assert.deepEqual(
    await selectPersonalRestoreFromRegistry(s, async () => {
      throw new Error("registry unavailable");
    }),
    { kind: "blocked" },
  );
});

test("registry bridge allows explicitly new empty root and checks attached evidence", async () => {
  const s = scenario();
  const row = registryRow(s);
  const blank = {
    ...row,
    workspaceState: "new" as const,
    canonicalHead: null,
    saved: null,
    verifiedArchive: null,
  };
  assert.deepEqual(
    await selectPersonalRestoreFromRegistry(s, async () => [blank]),
    { kind: "initialize-empty", binding: s.active },
  );
  assert.deepEqual(
    await selectPersonalRestoreFromRegistry(s, async () => [
      { ...blank, canonicalHead: row.canonicalHead },
    ]),
    { kind: "blocked" },
  );
  const attached = {
    ...row,
    workspaceState: "attached" as const,
    attachedEvidence: row.binding,
  };
  assert.deepEqual(
    await selectPersonalRestoreFromRegistry(s, async () => [attached]),
    { kind: "already-attached" },
  );
  assert.deepEqual(
    await selectPersonalRestoreFromRegistry(s, async () => [
      {
        ...attached,
        attachedEvidence: { ...row.binding, workspaceGeneration: "old" },
      },
    ]),
    { kind: "blocked" },
  );
});
