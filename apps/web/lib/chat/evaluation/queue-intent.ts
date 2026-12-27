/** Offline contract experiment, not imported into ChatComposer or API routes. */
export type Scope = { accountId: string; chatId: string };
export type Envelope = {
  text: string;
  payload: unknown;
  modelId: string;
  reasoningEffort: string | null;
};
export type QueueIntent = {
  version: 1;
  scopeKey: string;
  id: string;
  envelopeHash: string;
  modelId: string;
  reasoningEffort: string | null;
  mode: "queue";
  draftRevision: string;
  createdAt: number;
};
export type IntentStore = {
  read(key: string): string | null;
  // Must be atomic across tabs; localStorage read/write alone is NOT CAS.
  compareAndSet(key: string, expected: string | null, next: string): boolean;
};
type Draft = {
  scope: Scope;
  revision: string;
  // Resolved selection and exact rebuilt wire payload; null means unavailable.
  envelope: Envelope | null;
  mode: "queue" | "direct" | "inbox";
};
export type IntentResult =
  | {
      kind: "ready";
      intent: QueueIntent;
      envelope: Envelope;
      retryPermit?: { id: string; expiresAt: number };
    }
  | { kind: "unknown"; reason: string; intent?: QueueIntent }
  | { kind: "receipt-required"; intent: QueueIntent }
  | { kind: "confirmed"; intent: QueueIntent };

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_NODES = 100_000;
const MAX_RECORDS = 40;
const TTL_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const SELECTOR = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const encoder = new TextEncoder();
const unknown = (reason: string, intent?: QueueIntent): IntentResult => ({
  kind: "unknown",
  reason,
  ...(intent ? { intent } : {}),
});

async function sha256(text: string): Promise<string> {
  const buffer = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Matches queue-continuity.ts v1 canonical hash on the effective POST
 * body after JSON wire normalization, not the composer-only built.payload.
 * Browser evaluation uses bounded UTF-8 bytes and WebCrypto; parity with
 * the actual server transaction is tested without a database. */
export async function canonicalQueueEnvelope(
  envelope: Envelope,
): Promise<{ envelope: Envelope; hash: string } | null> {
  try {
    if (
      typeof envelope.text !== "string" ||
      !envelope.text.trim() ||
      envelope.text.trim().length > 8000 ||
      typeof envelope.modelId !== "string" ||
      !SELECTOR.test(envelope.modelId) ||
      (envelope.reasoningEffort !== null &&
        (typeof envelope.reasoningEffort !== "string" ||
          !SELECTOR.test(envelope.reasoningEffort)))
    )
      return null;
    // Matches the JSON POST body: omitted object properties are omitted on
    // the wire, while array order and nulls remain meaningful.
    const wireJson = JSON.stringify({
      text: envelope.text.trim(),
      payload: envelope.payload,
      modelId: envelope.modelId,
      reasoningEffort: envelope.reasoningEffort,
    });
    const wire = JSON.parse(wireJson) as Envelope;
    if (!wire.payload || typeof wire.payload !== "object") return null;
    const chunks: string[] = [];
    let bytes = 0,
      nodes = 0;
    const write = (part: string) => {
      bytes += encoder.encode(part).length;
      if (bytes > MAX_BYTES) throw new Error("byte limit");
      chunks.push(part);
    };
    const visit = (value: unknown, depth: number) => {
      if (++nodes > MAX_NODES || depth > MAX_DEPTH)
        throw new Error("shape limit");
      if (Array.isArray(value)) {
        write("[");
        value.forEach((item, index) => {
          if (index) write(",");
          visit(item, depth + 1);
        });
        write("]");
      } else if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length > MAX_NODES - nodes) throw new Error("node limit");
        keys.sort();
        write("{");
        keys.forEach((key, index) => {
          if (index) write(",");
          write(JSON.stringify(key));
          write(":");
          visit(record[key], depth + 1);
        });
        write("}");
      } else {
        const encoded = JSON.stringify(value);
        if (encoded === undefined) throw new Error("not JSON");
        write(encoded);
      }
    };
    visit({ version: 1, kind: "queue_prompt_accepted", ...wire }, 0);
    return { envelope: wire, hash: await sha256(chunks.join("")) };
  } catch {
    return null;
  }
}

async function keys(scope: Scope) {
  if (
    typeof scope.accountId !== "string" ||
    typeof scope.chatId !== "string" ||
    !scope.accountId ||
    !scope.chatId ||
    scope.accountId.length > 256 ||
    scope.chatId.length > 256
  )
    throw new Error("invalid scope");
  return {
    key:
      "entry.queue-intents.v1." +
      (await sha256(JSON.stringify([scope.accountId]))),
    scopeKey: await sha256(JSON.stringify([scope.accountId, scope.chatId])),
  };
}

function validIntent(record: QueueIntent): boolean {
  return (
    record.version === 1 &&
    HASH.test(record.scopeKey) &&
    UUID.test(record.id) &&
    HASH.test(record.envelopeHash) &&
    typeof record.modelId === "string" &&
    SELECTOR.test(record.modelId) &&
    (record.reasoningEffort === null ||
      (typeof record.reasoningEffort === "string" &&
        SELECTOR.test(record.reasoningEffort))) &&
    record.mode === "queue" &&
    UUID.test(record.draftRevision) &&
    Number.isSafeInteger(record.createdAt) &&
    record.createdAt >= 0 &&
    Object.keys(record).sort().join(",") ===
      "createdAt,draftRevision,envelopeHash,id,mode,modelId,reasoningEffort,scopeKey,version"
  );
}
function load(raw: string | null): QueueIntent[] {
  if (raw === null) return [];
  // Do not silently discard corrupt records; previous submission unknown.
  if (raw.length > 64 * 1024) throw new Error("invalid storage");
  const parsed = JSON.parse(raw) as QueueIntent[];
  if (
    !Array.isArray(parsed) ||
    parsed.length > MAX_RECORDS ||
    !parsed.every(validIntent) ||
    new Set(parsed.map((item) => item.scopeKey)).size !== parsed.length
  )
    throw new Error("invalid storage");
  return parsed;
}
function active(intent: QueueIntent, now: number): boolean {
  return (
    Number.isSafeInteger(now) &&
    now >= intent.createdAt &&
    now - intent.createdAt < TTL_MS
  );
}

export async function beginExplicitQueueIntent(
  store: IntentStore,
  draft: Draft,
  now: number,
  newId: string,
): Promise<IntentResult> {
  try {
    if (
      draft.mode !== "queue" ||
      !draft.envelope ||
      !UUID.test(draft.revision) ||
      !UUID.test(newId) ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      return unknown("unreproducible draft or mode");
    const { key, scopeKey } = await keys(draft.scope);
    const raw = store.read(key);
    const records = load(raw);
    const prior = records.find((record) => record.scopeKey === scopeKey);
    if (prior) {
      if (active(prior, now))
        return { kind: "receipt-required", intent: prior };
      // Expiration is NOT evidence of rejection. Explicit resolution/new
      // user intent is required; never silently replace an expired record.
      return unknown("expired intent needs explicit resolution", prior);
    }
    const canonical = await canonicalQueueEnvelope(draft.envelope);
    if (!canonical) return unknown("unreproducible envelope");
    // TTL disables retry eligibility; unresolved records are not evicted
    // just to admit another chat. Capacity is a safe refusal, not evidence.
    if (records.length >= MAX_RECORDS)
      return unknown("intent capacity reached");
    const intent: QueueIntent = {
      version: 1,
      scopeKey,
      id: newId,
      envelopeHash: canonical.hash,
      modelId: canonical.envelope.modelId,
      reasoningEffort: canonical.envelope.reasoningEffort,
      mode: "queue",
      draftRevision: draft.revision,
      createdAt: now,
    };
    // Persist and confirm before a caller may dispatch. No dispatch here.
    if (!store.compareAndSet(key, raw, JSON.stringify([...records, intent])))
      return unknown("intent storage changed");
    return { kind: "ready", intent, envelope: canonical.envelope };
  } catch {
    return unknown("intent storage unavailable");
  }
}

/** Reload is a read-only discovery step; it cannot emit a dispatch. */
export async function inspectQueueIntent(
  store: IntentStore,
  scope: Scope,
  now: number,
): Promise<IntentResult> {
  try {
    const { key, scopeKey } = await keys(scope);
    const intent = load(store.read(key)).find(
      (item) => item.scopeKey === scopeKey,
    );
    return intent && active(intent, now)
      ? { kind: "receipt-required", intent }
      : unknown("missing or expired intent is not proof of rejection", intent);
  } catch {
    return unknown("intent storage unavailable");
  }
}

/** Only explicit user retry after exact receipt/reconciliation; uses the same
 * ID and rebuilt POST envelope. The user may deliberately leave a newer draft
 * onscreen; this contract does not overwrite/clear it. */
export async function prepareExplicitQueueRetry(
  store: IntentStore,
  draft: Draft,
  now: number,
  proof: ReceiptProof,
): Promise<IntentResult> {
  const discovered = await inspectQueueIntent(store, draft.scope, now);
  if (discovered.kind !== "receipt-required") return discovered;
  const intent = discovered.intent;
  const outcome = await reconcileQueueIntent(draft.scope, intent, proof, now);
  if (outcome === "accepted") return { kind: "confirmed", intent };
  if (
    outcome !== "not-committed" ||
    proof.kind !== "authoritative-not-committed"
  )
    return unknown("no authoritative noncommit proof");
  if (
    draft.mode !== intent.mode ||
    draft.revision !== intent.draftRevision ||
    !draft.envelope ||
    draft.envelope.modelId !== intent.modelId ||
    draft.envelope.reasoningEffort !== intent.reasoningEffort
  )
    return unknown("draft, selection or route changed");
  const canonical = await canonicalQueueEnvelope(draft.envelope);
  if (!canonical || canonical.hash !== intent.envelopeHash)
    return unknown("original envelope unavailable or changed");
  // A second read after async hashing fences replacement/removal before
  // signaling readiness; runtime also needs single-dispatch coordination.
  const latest = await inspectQueueIntent(store, draft.scope, now);
  if (
    latest.kind !== "receipt-required" ||
    JSON.stringify(latest.intent) !== JSON.stringify(intent)
  )
    return unknown("intent changed while rebuilding");
  return {
    kind: "ready",
    intent,
    envelope: canonical.envelope,
    retryPermit: { id: proof.permitId, expiresAt: proof.permitExpiresAt },
  };
}

/** These are trusted *future API adapter* receipts, not arbitrary response
 * bodies or a public endpoint. Every positive/negative proof must match
 * authenticated account/chat, original ID and canonical digest version. */
type ReceiptIdentity = {
  scope: Scope;
  id: string;
  version: 1;
  envelopeHash: string;
};
export type ReceiptProof =
  | (ReceiptIdentity & { kind: "journal-accepted" | "exact-consumed" })
  | (ReceiptIdentity & {
      kind: "authoritative-not-committed";
      // Future ingress must atomically consume/fence this short permit on
      // exact same command; a past absence lookup is not a dispatch right.
      permitId: string;
      permitExpiresAt: number;
    })
  | {
      kind:
        | "absent"
        | "drained"
        | "deleted"
        | "unavailable"
        | "identity-only-consumed";
    };

export async function reconcileQueueIntent(
  scope: Scope,
  intent: QueueIntent,
  proof: ReceiptProof,
  now?: number,
): Promise<"accepted" | "not-committed" | "unknown"> {
  if (!("scope" in proof)) return "unknown";
  try {
    const { scopeKey } = await keys(scope);
    const proofKeys = await keys(proof.scope);
    if (
      scopeKey !== intent.scopeKey ||
      proofKeys.scopeKey !== scopeKey ||
      proof.id !== intent.id ||
      proof.version !== intent.version ||
      proof.envelopeHash !== intent.envelopeHash
    )
      return "unknown";
    if (proof.kind === "authoritative-not-committed")
      return typeof now === "number" &&
        Number.isSafeInteger(now) &&
        UUID.test(proof.permitId) &&
        Number.isSafeInteger(proof.permitExpiresAt) &&
        proof.permitExpiresAt > now &&
        proof.permitExpiresAt - now <= 60_000
        ? "not-committed"
        : "unknown";
    return proof.kind === "journal-accepted" || proof.kind === "exact-consumed"
      ? "accepted"
      : "unknown";
  } catch {
    return "unknown";
  }
}

export async function mayClearAcknowledgedDraft(
  draft: Draft,
  intent: QueueIntent,
  proof: ReceiptProof,
): Promise<boolean> {
  if (
    (await reconcileQueueIntent(draft.scope, intent, proof)) !== "accepted" ||
    draft.revision !== intent.draftRevision ||
    draft.mode !== intent.mode ||
    !draft.envelope
  )
    return false;
  const canonical = await canonicalQueueEnvelope(draft.envelope);
  return canonical?.hash === intent.envelopeHash;
}

/** Drop a proven terminal intent only if the stored record is exactly the
 * observed one. This never clears a draft. Unknown outcomes stay unresolved. */
export async function retireProvenIntent(
  store: IntentStore,
  scope: Scope,
  observed: QueueIntent,
  proof: ReceiptProof,
): Promise<boolean> {
  if ((await reconcileQueueIntent(scope, observed, proof)) !== "accepted")
    return false;
  try {
    const { key, scopeKey } = await keys(scope);
    const raw = store.read(key);
    const records = load(raw);
    const current = records.find((record) => record.scopeKey === scopeKey);
    if (!current || JSON.stringify(current) !== JSON.stringify(observed))
      return false;
    return store.compareAndSet(
      key,
      raw,
      JSON.stringify(records.filter((record) => record.scopeKey !== scopeKey)),
    );
  } catch {
    return false;
  }
}
