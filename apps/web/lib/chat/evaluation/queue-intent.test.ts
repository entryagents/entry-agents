import { describe, expect, test } from "bun:test";
import { getTableName, type Table } from "drizzle-orm";
import { admitQueuedPrompt } from "@/lib/db/queue-continuity";
import type { DrizzleClient } from "@/lib/db/client-impl";
import type { QueuedPrompt } from "../queue-mutations";
import { packDrafts, unpackDrafts } from "../composer-drafts";
import {
  beginExplicitQueueIntent,
  canonicalQueueEnvelope,
  inspectQueueIntent,
  mayClearAcknowledgedDraft,
  prepareExplicitQueueRetry,
  reconcileQueueIntent,
  retireProvenIntent,
  type Envelope,
  type IntentResult,
  type IntentStore,
  type QueueIntent,
  type ReceiptProof,
  type Scope,
} from "./queue-intent";

const scope: Scope = { accountId: "fixture-account", chatId: "fixture-chat" };
const now = 1_000_000;
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const draft = (overrides: Partial<Envelope> = {}) => ({
  scope,
  mode: "queue" as const,
  revision: id(100),
  envelope: {
    text: "  fixture confidential prompt  ",
    payload: { text: "  fixture confidential prompt  ", files: undefined },
    modelId: "fixture/model-a",
    reasoningEffort: "high",
    ...overrides,
  },
});

class MemoryStore implements IntentStore {
  readonly values = new Map<string, string>();
  failRead = false;
  failWrite = false;
  conflict = false;
  read(key: string) {
    if (this.failRead) throw new Error("storage restricted");
    return this.values.get(key) ?? null;
  }
  compareAndSet(key: string, expected: string | null, next: string) {
    if (this.failWrite) throw new Error("quota");
    if (this.conflict || this.read(key) !== expected) return false;
    this.values.set(key, next);
    return true;
  }
}
function ready(result: IntentResult) {
  if (result.kind !== "ready") throw new Error(`Unexpected ${result.kind}`);
  return result;
}
function proof(
  intent: QueueIntent,
  kind: "journal-accepted" | "exact-consumed" | "authoritative-not-committed",
  owner = scope,
): ReceiptProof {
  const identity = {
    scope: owner,
    id: intent.id,
    version: 1 as const,
    envelopeHash: intent.envelopeHash,
  };
  return kind === "authoritative-not-committed"
    ? { ...identity, kind, permitId: id(999), permitExpiresAt: now + 30_000 }
    : { ...identity, kind };
}

/** Actual server admission function, in-memory transaction adapter only.
 * Captures real private v1 payloadHash written to event values; no DB client,
 * network or workflow. This is hash/decision parity, not DB atomicity proof. */
function mockIngress() {
  let queue: QueuedPrompt[] = [];
  let sequence = 0;
  const events = new Map<
    string,
    {
      commandId: string;
      sequence: bigint;
      queueAfterCount: number;
      tenantId: string;
      version: number;
      kind: string;
      payloadHash: string;
    }
  >();
  const consumed = new Set<string>();
  async function post(commandId: string, envelope: Envelope, dropAck = false) {
    const encoded = JSON.stringify(envelope);
    const wire = JSON.parse(encoded) as Envelope;
    // The real route trims text and includes effective model and effort.
    const prompt: QueuedPrompt = {
      id: commandId,
      text: wire.text.trim(),
      payload: wire.payload,
      modelId: wire.modelId,
      reasoningEffort: wire.reasoningEffort,
      createdAt: new Date(now).toISOString(),
    };
    const tx = {
      select() {
        let rows: unknown[] = [];
        const chain = {
          from(table: Table) {
            switch (getTableName(table)) {
              case "sessions":
                rows = [{ id: "fixture-session" }];
                break;
              case "chats":
                rows = [{ queuedPrompts: queue, sessionId: "fixture-session" }];
                break;
              case "chat_continuity_events":
                rows = events.has(commandId) ? [events.get(commandId)] : [];
                break;
              case "chat_messages":
                rows = consumed.has(commandId) ? [{ id: commandId }] : [];
                break;
              default:
                throw new Error("Unexpected select");
            }
            return chain;
          },
          where() {
            return chain;
          },
          limit() {
            return Object.assign(Promise.resolve(rows), {
              for: () => Promise.resolve(rows),
            });
          },
          for() {
            return Promise.resolve(rows);
          },
        };
        return chain;
      },
      update() {
        return {
          set(value: { queuedPrompts: QueuedPrompt[] }) {
            queue = value.queuedPrompts;
            return { where: async () => [] };
          },
        };
      },
      insert(table: Table) {
        if (getTableName(table) === "chat_continuity_heads")
          return {
            values: () => ({
              onConflictDoUpdate: () => ({
                returning: async () => [{ sequence: BigInt(++sequence) }],
              }),
            }),
          };
        if (getTableName(table) === "chat_continuity_events")
          return {
            values: async (
              event: typeof events extends Map<string, infer E> ? E : never,
            ) => {
              events.set(event.commandId, event);
            },
          };
        throw new Error("Unexpected insert");
      },
    };
    const db = {
      transaction: async (run: (transaction: typeof tx) => Promise<unknown>) =>
        run(tx),
    } as unknown as Pick<DrizzleClient, "transaction">;
    const outcome = await admitQueuedPrompt(db, {
      chatId: scope.chatId,
      userId: scope.accountId,
      sessionId: "fixture-session",
      prompt,
      clientSuppliedId: true,
      shadowEnabled: true,
    });
    if (dropAck) throw new Error("fixture lost ACK after commit");
    return outcome;
  }
  return {
    post,
    events,
    get queue() {
      return queue;
    },
    drain(commandId: string) {
      queue = queue.filter((item) => item.id !== commandId);
      consumed.add(commandId);
    },
    remove(commandId: string) {
      queue = queue.filter((item) => item.id !== commandId);
    },
  };
}

describe("off-path queue intent and authenticated proof contract", () => {
  test("canonical client digest matches real server journal for wire shapes; model/effort in digest", async () => {
    const ingress = mockIngress();
    const cases = [
      draft().envelope,
      draft({
        payload: { z: [null, "文", { b: 2, a: 1 }], text: "text" },
        reasoningEffort: null,
      }).envelope,
      draft({
        payload: {
          parts: [
            { type: "text", text: "fixture" },
            { type: "file", url: "data:text/plain;base64,YQ==" },
          ],
        },
      }).envelope,
    ];
    for (const [i, envelope] of cases.entries()) {
      const canonical = await canonicalQueueEnvelope(envelope);
      expect(canonical).not.toBeNull();
      expect((await ingress.post(id(i + 1), envelope)).kind).toBe("accepted");
      expect(ingress.events.get(id(i + 1))?.payloadHash).toBe(canonical!.hash);
    }
    expect(
      (await canonicalQueueEnvelope(
        draft({ modelId: "fixture/model-b" }).envelope,
      ))!.hash,
    ).not.toBe((await canonicalQueueEnvelope(draft().envelope))!.hash);
    expect(
      (await canonicalQueueEnvelope(
        draft({ reasoningEffort: "low" }).envelope,
      ))!.hash,
    ).not.toBe((await canonicalQueueEnvelope(draft().envelope))!.hash);
    const reordered = draft({
      payload: { text: "text", z: [null, "文", { a: 1, b: 2 }] },
      reasoningEffort: null,
    });
    expect((await canonicalQueueEnvelope(reordered.envelope))!.hash).toBe(
      (await canonicalQueueEnvelope(cases[1]!))!.hash,
    );
  });

  test("actual old mount ID strategy plus restored text requeues after dropped ACK; new proof avoids it", async () => {
    const oldIngress = mockIngress();
    // Mirrors ChatComposer's ephemeral attemptRef and actual draft pack/unpack;
    // a remount cannot recover the previous ref. Not a production duplicate claim.
    const mount = (freshId: string) => {
      let attempt: { fingerprint: string; id: string } | null = null;
      return (envelope: Envelope) => {
        const fingerprint = JSON.stringify(envelope.payload);
        if (attempt?.fingerprint !== fingerprint)
          attempt = { fingerprint, id: freshId };
        return attempt.id;
      };
    };
    const firstDraft = draft();
    const mounted = mount(id(1));
    const first = mounted(firstDraft.envelope);
    expect(
      mounted({
        ...firstDraft.envelope,
        modelId: "fixture/model-b",
        reasoningEffort: "low",
      }),
    ).toBe(first);
    await expect(
      oldIngress.post(first, firstDraft.envelope, true),
    ).rejects.toThrow("lost ACK");
    const restoredText = unpackDrafts(
      JSON.stringify(packDrafts({ [scope.chatId]: firstDraft.envelope.text })),
    )[scope.chatId];
    expect(restoredText).toBe(firstDraft.envelope.text);
    const second = mount(id(2))(firstDraft.envelope);
    expect(second).not.toBe(first);
    expect((await oldIngress.post(second, firstDraft.envelope)).kind).toBe(
      "accepted",
    );
    expect(oldIngress.queue.map((item) => item.id)).toEqual([id(1), id(2)]);

    const store = new MemoryStore();
    const ingress = mockIngress();
    const created = ready(
      await beginExplicitQueueIntent(store, firstDraft, now, id(3)),
    );
    expect([...store.values.values()][0]).not.toContain(
      "fixture confidential prompt",
    );
    await expect(
      ingress.post(created.intent.id, created.envelope, true),
    ).rejects.toThrow("lost ACK");
    // New tab/reload: read-only discovery, no automatic dispatch.
    expect((await inspectQueueIntent(store, scope, now + 1000)).kind).toBe(
      "receipt-required",
    );
    expect(ingress.queue).toHaveLength(1);
    const event = ingress.events.get(created.intent.id)!;
    expect(event.payloadHash).toBe(created.intent.envelopeHash);
    const accepted = proof(created.intent, "journal-accepted");
    expect(
      (await prepareExplicitQueueRetry(store, firstDraft, now + 1000, accepted))
        .kind,
    ).toBe("confirmed");
    expect(
      await mayClearAcknowledgedDraft(firstDraft, created.intent, accepted),
    ).toBe(true);
    expect(
      await retireProvenIntent(store, scope, created.intent, accepted),
    ).toBe(true);
    expect(ingress.queue).toHaveLength(1);
  });

  test("authoritative fenced noncommit allows explicit same-ID retry, absence does not", async () => {
    const store = new MemoryStore();
    const ingress = mockIngress();
    const created = ready(
      await beginExplicitQueueIntent(store, draft(), now, id(10)),
    );
    expect(
      (
        await prepareExplicitQueueRetry(store, draft(), now + 10, {
          kind: "absent",
        })
      ).kind,
    ).toBe("unknown");
    const retry = ready(
      await prepareExplicitQueueRetry(
        store,
        draft(),
        now + 10,
        proof(created.intent, "authoritative-not-committed"),
      ),
    );
    expect(retry.intent.id).toBe(created.intent.id);
    expect(retry.retryPermit).toEqual({ id: id(999), expiresAt: now + 30_000 });
    expect(
      (
        await prepareExplicitQueueRetry(
          store,
          draft(),
          now + 30_000,
          proof(created.intent, "authoritative-not-committed"),
        )
      ).kind,
    ).toBe("unknown");

    expect(await ingress.post(retry.intent.id, retry.envelope)).toMatchObject({
      kind: "accepted",
    });
    expect(ingress.queue).toHaveLength(1);
  });

  test("drained/deleted/identity-only consumed stay unknown without matching authoritative evidence", async () => {
    for (const disposition of [
      "drained",
      "deleted",
      "identity-only-consumed",
      "absent",
      "unavailable",
    ] as const) {
      const store = new MemoryStore();
      const ingress = mockIngress();
      const created = ready(
        await beginExplicitQueueIntent(store, draft(), now, id(20)),
      );
      await ingress.post(created.intent.id, created.envelope);
      if (disposition === "drained" || disposition === "identity-only-consumed")
        ingress.drain(created.intent.id);
      else ingress.remove(created.intent.id);
      expect(
        await reconcileQueueIntent(scope, created.intent, {
          kind: disposition,
        }),
      ).toBe("unknown");
      expect(
        (
          await prepareExplicitQueueRetry(store, draft(), now + 1, {
            kind: disposition,
          })
        ).kind,
      ).toBe("unknown");
      expect(
        await retireProvenIntent(store, scope, created.intent, {
          kind: disposition,
        }),
      ).toBe(false);
      expect(ingress.queue).toHaveLength(0);
      expect(
        await reconcileQueueIntent(
          scope,
          created.intent,
          proof(created.intent, "journal-accepted"),
        ),
      ).toBe("accepted");
    }
    const store = new MemoryStore();
    const created = ready(
      await beginExplicitQueueIntent(store, draft(), now, id(21)),
    );
    expect(
      await reconcileQueueIntent(
        scope,
        created.intent,
        proof(created.intent, "exact-consumed"),
      ),
    ).toBe("accepted");
    expect(
      await reconcileQueueIntent(scope, created.intent, {
        ...proof(created.intent, "exact-consumed"),
        envelopeHash: "a".repeat(64),
      } as ReceiptProof),
    ).toBe("unknown");
  });

  test("same text with changed model/effort, new revision or direct/inbox mode never reuses ID", async () => {
    const store = new MemoryStore();
    const original = draft();
    const created = ready(
      await beginExplicitQueueIntent(store, original, now, id(30)),
    );
    const noncommit = proof(created.intent, "authoritative-not-committed");
    for (const changed of [
      draft({ modelId: "fixture/model-b" }),
      draft({ reasoningEffort: "low" }),
      { ...original, revision: id(101) },
      { ...original, mode: "direct" as const },
      { ...original, mode: "inbox" as const },
      draft({ text: "different", payload: { text: "different" } }),
    ])
      expect(
        (await prepareExplicitQueueRetry(store, changed, now + 10, noncommit))
          .kind,
      ).toBe("unknown");
    expect(
      (
        await beginExplicitQueueIntent(
          store,
          { ...original, revision: id(102) },
          now + 10,
          id(31),
        )
      ).kind,
    ).toBe("receipt-required");
    expect(
      await mayClearAcknowledgedDraft(
        { ...original, revision: id(102) },
        created.intent,
        proof(created.intent, "journal-accepted"),
      ),
    ).toBe(false);
  });

  test("account/chat fenced reconciliation and storage, stale observed intent cannot clear a newer one", async () => {
    const store = new MemoryStore();
    const created = ready(
      await beginExplicitQueueIntent(store, draft(), now, id(40)),
    );
    const another = { accountId: "other-account", chatId: scope.chatId };
    const anotherChat = { ...scope, chatId: "another-chat" };
    expect((await inspectQueueIntent(store, another, now + 1)).kind).toBe(
      "unknown",
    );
    expect((await inspectQueueIntent(store, anotherChat, now + 1)).kind).toBe(
      "unknown",
    );
    expect(
      await reconcileQueueIntent(
        another,
        created.intent,
        proof(created.intent, "journal-accepted"),
      ),
    ).toBe("unknown");
    expect(
      await reconcileQueueIntent(
        scope,
        created.intent,
        proof(created.intent, "journal-accepted", anotherChat),
      ),
    ).toBe("unknown");
    const accepted = proof(created.intent, "journal-accepted");
    expect(
      await retireProvenIntent(store, scope, created.intent, accepted),
    ).toBe(true);
    const fresh = ready(
      await beginExplicitQueueIntent(
        store,
        { ...draft(), revision: id(104) },
        now + 2,
        id(41),
      ),
    );
    expect(
      await retireProvenIntent(store, scope, created.intent, accepted),
    ).toBe(false);
    expect(await inspectQueueIntent(store, scope, now + 3)).toEqual({
      kind: "receipt-required",
      intent: fresh.intent,
    });
  });

  test("storage unavailable, CAS conflict, capacity or expired intent never grants dispatch", async () => {
    for (const field of ["failRead", "failWrite", "conflict"] as const) {
      const store = new MemoryStore();
      store[field] = true;
      expect(
        (await beginExplicitQueueIntent(store, draft(), now, id(50))).kind,
      ).toBe("unknown");
    }
    const store = new MemoryStore();
    const created = ready(
      await beginExplicitQueueIntent(store, draft(), now, id(51)),
    );
    expect(
      (await inspectQueueIntent(store, scope, now + 24 * 60 * 60 * 1000)).kind,
    ).toBe("unknown");
    expect(
      (
        await beginExplicitQueueIntent(
          store,
          draft(),
          now + 24 * 60 * 60 * 1000,
          id(52),
        )
      ).kind,
    ).toBe("unknown");
    for (let i = 1; i < 40; i++) {
      expect(
        (
          await beginExplicitQueueIntent(
            store,
            { ...draft(), scope: { ...scope, chatId: `fixture-${i}` } },
            now,
            id(60 + i),
          )
        ).kind,
      ).toBe("ready");
    }
    expect(
      (
        await beginExplicitQueueIntent(
          store,
          { ...draft(), scope: { ...scope, chatId: "overflow" } },
          now,
          id(110),
        )
      ).kind,
    ).toBe("unknown");
    expect(
      await retireProvenIntent(
        store,
        scope,
        created.intent,
        proof(created.intent, "journal-accepted"),
      ),
    ).toBe(true);
  });

  test("cross-chat writes never evict expired unresolved intent; capacity refuses until proven retirement", async () => {
    const store = new MemoryStore();
    const created = ready(
      await beginExplicitQueueIntent(store, draft(), now, id(201)),
    );
    const expiredNow = now + 24 * 60 * 60 * 1000;
    const anotherChat = (n: number) => ({
      ...draft(),
      scope: { ...scope, chatId: `later-${n}` },
    });
    // The old implementation pruned the first record during this write;
    // revisiting the expired chat could then start a fresh command.
    expect(
      (
        await beginExplicitQueueIntent(
          store,
          anotherChat(1),
          expiredNow,
          id(202),
        )
      ).kind,
    ).toBe("ready");
    const discovered = await inspectQueueIntent(store, scope, expiredNow);
    expect(discovered).toEqual({
      kind: "unknown",
      reason: "missing or expired intent is not proof of rejection",
      intent: created.intent,
    });
    expect(
      (await beginExplicitQueueIntent(store, draft(), expiredNow, id(203)))
        .kind,
    ).toBe("unknown");
    expect(
      (
        await prepareExplicitQueueRetry(
          store,
          draft(),
          expiredNow,
          proof(created.intent, "authoritative-not-committed"),
        )
      ).kind,
    ).toBe("unknown");
    for (let i = 2; i < 40; i++) {
      expect(
        (
          await beginExplicitQueueIntent(
            store,
            anotherChat(i),
            expiredNow,
            id(300 + i),
          )
        ).kind,
      ).toBe("ready");
    }
    const overflow = anotherChat(40);
    expect(
      await beginExplicitQueueIntent(store, overflow, expiredNow, id(400)),
    ).toEqual({ kind: "unknown", reason: "intent capacity reached" });
    const persisted = [...store.values.values()][0]!;
    expect(JSON.parse(persisted)).toHaveLength(40);
    expect(
      await retireProvenIntent(store, scope, created.intent, {
        kind: "absent",
      }),
    ).toBe(false);
    if (discovered.kind !== "unknown" || !discovered.intent)
      throw new Error("Expired metadata not recoverable");
    expect(
      await retireProvenIntent(
        store,
        scope,
        discovered.intent,
        proof(created.intent, "journal-accepted"),
      ),
    ).toBe(true);
    expect(
      (await beginExplicitQueueIntent(store, overflow, expiredNow, id(400)))
        .kind,
    ).toBe("ready");
    expect(JSON.parse([...store.values.values()][0]!)).toHaveLength(40);
  });

  test("unavailable attachments cannot be reconstructed; no attachment payload or raw content in storage", async () => {
    const store = new MemoryStore();
    const rich = draft({
      payload: {
        parts: [
          { type: "text", text: "secret fixture" },
          { type: "file", url: "data:text/plain;base64,c2VjcmV0" },
        ],
      },
    });
    const created = ready(
      await beginExplicitQueueIntent(store, rich, now, id(80)),
    );
    const stored = [...store.values.values()].join("");
    expect(stored).not.toContain("secret fixture");
    expect(stored).not.toContain("c2VjcmV0");
    expect(stored).not.toContain("payload");
    const noncommit = proof(created.intent, "authoritative-not-committed");
    expect(
      (
        await prepareExplicitQueueRetry(
          store,
          { ...rich, envelope: null },
          now,
          noncommit,
        )
      ).kind,
    ).toBe("unknown");
    expect(
      (await prepareExplicitQueueRetry(store, draft(), now, noncommit)).kind,
    ).toBe("unknown");
    expect(
      ready(await prepareExplicitQueueRetry(store, rich, now, noncommit)).intent
        .id,
    ).toBe(created.intent.id);
  });
});
