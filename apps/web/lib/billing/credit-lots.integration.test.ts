import { beforeAll, describe, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));

const hasDb = Boolean(process.env.POSTGRES_URL);
const DAY = 86_400_000;
const daysFromNow = (d: number) => new Date(Date.now() + d * DAY);

type Mods = {
  db: typeof import("@/lib/db/client").db;
  schema: typeof import("@/lib/db/schema");
  ledger: typeof import("./credit-ledger");
  drizzle: typeof import("drizzle-orm");
};
let m: Mods;

beforeAll(async () => {
  if (!hasDb) return;
  m = {
    db: (await import("@/lib/db/client")).db,
    schema: await import("@/lib/db/schema"),
    ledger: await import("./credit-ledger"),
    drizzle: await import("drizzle-orm"),
  };
});

let seq = 0;
async function mkUser(o: {
  plan?: string;
  balance: number;
  pool?: number;
  anchor?: Date | null;
  createdAt?: Date;
  txs?: { type: string; amount: number; at?: Date }[];
  lots?: {
    kind: "plan" | "free" | "gifted" | "purchased";
    cents: number;
    expiresInDays: number;
  }[];
}) {
  const id = `lots-test-${Date.now()}-${seq++}`;
  await m.db.insert(m.schema.users).values({
    id,
    username: id,
    plan: (o.plan ?? "free") as never,
    creditBalanceCents: o.balance,
    planGrantBalanceCents: o.pool ?? 0,
    billingCycleAnchor: o.anchor ?? null,
    createdAt: o.createdAt ?? new Date(),
  });
  for (const t of o.txs ?? []) {
    await m.db.insert(m.schema.creditTransactions).values({
      id: `${id}-${seq++}`,
      userId: id,
      type: t.type as never,
      amountCents: t.amount,
      balanceAfterCents: o.balance,
      createdAt: t.at ?? new Date(),
    });
  }
  for (const l of o.lots ?? []) {
    await m.db.insert(m.schema.creditLots).values({
      id: `${id}-${seq++}`,
      userId: id,
      kind: l.kind,
      originalCents: l.cents,
      remainingCents: l.cents,
      expiresAt: daysFromNow(l.expiresInDays),
    });
  }
  return id;
}

async function snapshot(userId: string) {
  const { eq } = m.drizzle;
  const [u] = await m.db
    .select()
    .from(m.schema.users)
    .where(eq(m.schema.users.id, userId));
  const lots = await m.db
    .select()
    .from(m.schema.creditLots)
    .where(eq(m.schema.creditLots.userId, userId));
  const live = lots.filter((l) => l.remainingCents > 0);
  const sum = live.reduce((s, l) => s + l.remainingCents, 0);
  const planSum = live
    .filter((l) => l.kind === "plan")
    .reduce((s, l) => s + l.remainingCents, 0);
  return { u: u!, lots, live, sum, planSum };
}

/** Invariants that must hold after every operation. */
async function expectConsistent(userId: string) {
  const s = await snapshot(userId);
  expect(s.sum).toBe(Math.max(0, s.u.creditBalanceCents));
  expect(s.u.planGrantBalanceCents).toBe(s.planSum);
  for (const l of s.lots) expect(l.remainingCents).toBeGreaterThanOrEqual(0);
  return s;
}

const remainingOf = (s: Awaited<ReturnType<typeof snapshot>>, kind: string) =>
  s.live
    .filter((l) => l.kind === kind)
    .reduce((a, l) => a + l.remainingCents, 0);

describe.skipIf(!hasDb)("credit lots against Postgres", () => {
  test("new signup: free lot created on first touch, debit spends it", async () => {
    const id = await mkUser({
      balance: 100,
      txs: [{ type: "signup_trial", amount: 100 }],
    });
    await m.ledger.debitUsage(id, 30);
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(70);
    expect(remainingOf(s, "free")).toBe(70);
  });

  test("old user touched late: free credit gets the 14 day floor, not expired", async () => {
    const id = await mkUser({
      balance: 100,
      createdAt: daysFromNow(-200),
      txs: [{ type: "signup_trial", amount: 100, at: daysFromNow(-200) }],
    });
    const b = await m.ledger.getUserCreditBreakdown(id);
    expect(b.freeCreditCents).toBe(100);
    const s = await expectConsistent(id);
    const exp = s.live[0]!.expiresAt.getTime() - Date.now();
    expect(exp).toBeGreaterThan(13.9 * DAY);
  });

  test("legacy paid account with every credit type converts to lots that sum to balance", async () => {
    const id = await mkUser({
      plan: "pro",
      balance: 44671,
      pool: 11350,
      anchor: daysFromNow(-10),
      txs: [
        { type: "signup_trial", amount: 100, at: daysFromNow(-300) },
        { type: "subscription_grant", amount: 42000, at: daysFromNow(-10) },
        { type: "admin_adjustment", amount: 27721, at: daysFromNow(-50) },
        { type: "topup", amount: 5500, at: daysFromNow(-20) },
      ],
    });
    const b = await m.ledger.getUserCreditBreakdown(id);
    expect(b.totalBalanceCents).toBe(44671);
    expect(b.planCreditCents).toBe(11350);
    expect(b.purchasedCreditCents).toBe(5500);
    const s = await expectConsistent(id);
    for (const l of s.live) {
      expect(l.expiresAt.getTime() - Date.now()).toBeGreaterThan(13.9 * DAY);
    }
  });

  test("unattributable legacy credit keeps a long window and is not labelled plan credit", async () => {
    const id = await mkUser({
      plan: "pro",
      balance: 10000,
      pool: 3000,
      anchor: daysFromNow(-10),
      txs: [{ type: "subscription_grant", amount: 3000 }],
    });
    const b = await m.ledger.getUserCreditBreakdown(id);
    expect(b.planCreditCents).toBe(3000);
    expect(b.giftedCreditCents).toBe(7000);
    const s = await expectConsistent(id);
    const gifted = s.live.find((l) => l.kind === "gifted")!;
    expect((gifted.expiresAt.getTime() - Date.now()) / DAY).toBeGreaterThan(89);
  });

  test("spend order: free first, then soonest expiry, ties plan before purchased", async () => {
    const id = await mkUser({
      plan: "pro",
      balance: 1000,
      pool: 300,
      anchor: daysFromNow(-1),
      lots: [
        { kind: "free", cents: 100, expiresInDays: 20 },
        { kind: "gifted", cents: 300, expiresInDays: 60 },
        { kind: "purchased", cents: 300, expiresInDays: 30 },
        { kind: "plan", cents: 300, expiresInDays: 10 },
      ],
    });
    await m.ledger.debitUsage(id, 450);
    const s = await expectConsistent(id);
    expect(remainingOf(s, "free")).toBe(0);
    expect(remainingOf(s, "plan")).toBe(0);
    expect(remainingOf(s, "purchased")).toBe(250);
    expect(remainingOf(s, "gifted")).toBe(300);
  });

  test("expired lots are removed with one ledger row per kind", async () => {
    const id = await mkUser({
      balance: 800,
      lots: [
        { kind: "free", cents: 100, expiresInDays: -1 },
        { kind: "gifted", cents: 200, expiresInDays: -2 },
        { kind: "purchased", cents: 500, expiresInDays: 40 },
      ],
    });
    const r = await m.ledger.expireStaleTopUps(id);
    expect(r.expiredCents).toBe(300);
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(500);
    const { eq, and } = m.drizzle;
    const rows = await m.db
      .select()
      .from(m.schema.creditTransactions)
      .where(
        and(
          eq(m.schema.creditTransactions.userId, id),
          eq(m.schema.creditTransactions.type, "grant_expiry"),
        ),
      );
    expect(rows.length).toBe(2);
  });

  test("an expired lot is never spent even if it is the soonest", async () => {
    const id = await mkUser({
      balance: 300,
      lots: [
        { kind: "gifted", cents: 100, expiresInDays: -1 },
        { kind: "purchased", cents: 200, expiresInDays: 30 },
      ],
    });
    await m.ledger.debitUsage(id, 50);
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(150);
    expect(remainingOf(s, "purchased")).toBe(150);
  });

  test("debit past zero goes negative, next top-up pays the deficit first", async () => {
    const id = await mkUser({
      balance: 50,
      lots: [{ kind: "purchased", cents: 50, expiresInDays: 30 }],
    });
    await m.ledger.debitUsage(id, 200);
    let s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(-150);
    await m.ledger.applyTopup(id, 500, `ref-${id}`);
    s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(350);
    expect(remainingOf(s, "purchased")).toBe(350);
  });

  test("renewal replaces last cycle's plan credit and keeps other lots", async () => {
    const id = await mkUser({
      plan: "pro",
      balance: 500,
      pool: 400,
      anchor: daysFromNow(-29),
      lots: [
        { kind: "plan", cents: 400, expiresInDays: 4 },
        { kind: "gifted", cents: 100, expiresInDays: 60 },
      ],
    });
    await m.ledger.grantSubscriptionRenewal(id, "pro", `renew-${id}`);
    const s = await expectConsistent(id);
    const { getPlanDefinition } = await import("./plans");
    const grant = getPlanDefinition("pro").creditGrantCents;
    expect(remainingOf(s, "plan")).toBe(grant);
    expect(remainingOf(s, "gifted")).toBe(100);
    expect(s.u.creditBalanceCents).toBe(grant + 100);
  });

  test("lapsed subscription reverts to free, expires plan credit only", async () => {
    const id = await mkUser({
      plan: "pro",
      balance: 700,
      pool: 400,
      anchor: daysFromNow(-45),
      lots: [
        { kind: "plan", cents: 400, expiresInDays: 5 },
        { kind: "purchased", cents: 300, expiresInDays: 50 },
      ],
    });
    const st = await m.ledger.getUserBillingState(id);
    expect(st?.plan).toBe("free");
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(300);
    expect(remainingOf(s, "purchased")).toBe(300);
  });

  test("parallel usage events never lose or double charge cents", async () => {
    const id = await mkUser({
      balance: 5000,
      lots: [
        { kind: "free", cents: 1000, expiresInDays: 20 },
        { kind: "purchased", cents: 4000, expiresInDays: 40 },
      ],
    });
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        m.ledger.recordBillableUsage(id, 0.37, {
          billingReference: `par-${id}-${i}`,
        }),
      ),
    );
    const charged = results.reduce((s, r) => s + r.chargedCents, 0);
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(5000 - charged);
    // 30 * 37 cents of cost => 1110 cents total, minus the carried sub-cent remainder
    expect(charged + Math.floor(s.u.billingAccruedMicros / 10_000)).toBe(1110);
  });

  test("duplicate usage reference charges once", async () => {
    const id = await mkUser({
      balance: 1000,
      lots: [{ kind: "free", cents: 1000, expiresInDays: 20 }],
    });
    const a = await m.ledger.recordBillableUsage(id, 1, {
      billingReference: `dup-${id}`,
    });
    const b = await m.ledger.recordBillableUsage(id, 1, {
      billingReference: `dup-${id}`,
    });
    expect(a.chargedCents).toBe(100);
    expect(b.duplicate).toBe(true);
    await expectConsistent(id);
  });

  test("parallel debit and top-up stay consistent", async () => {
    const id = await mkUser({
      balance: 1000,
      lots: [{ kind: "free", cents: 1000, expiresInDays: 20 }],
    });
    await Promise.all([
      ...Array.from({ length: 10 }, () => m.ledger.debitUsage(id, 25)),
      ...Array.from({ length: 5 }, (_, i) =>
        m.ledger.applyTopup(id, 100, `tp-${id}-${i}`),
      ),
    ]);
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(1000 - 250 + 500);
  });

  test("admin gift and admin claw-back keep lots in step", async () => {
    const id = await mkUser({
      balance: 100,
      lots: [{ kind: "free", cents: 100, expiresInDays: 20 }],
    });
    await m.ledger.creditAccount(id, 1000, "admin_adjustment", {
      description: "gift",
    });
    let s = await expectConsistent(id);
    expect(remainingOf(s, "gifted")).toBe(1000);
    const gifted = s.live.find((l) => l.kind === "gifted")!;
    const days = (gifted.expiresAt.getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
    await m.ledger.debitAccountAdmin(id, 5000);
    s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(0);
  });

  test("balance edited by hand upward is repaired into a lot", async () => {
    const id = await mkUser({
      balance: 100,
      lots: [{ kind: "free", cents: 100, expiresInDays: 20 }],
    });
    const { eq } = m.drizzle;
    await m.db
      .update(m.schema.users)
      .set({ creditBalanceCents: 600 })
      .where(eq(m.schema.users.id, id));
    await m.ledger.debitUsage(id, 10);
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBe(590);
  });

  test("balance edited by hand downward while an expired lot exists is not double counted", async () => {
    const id = await mkUser({
      balance: 100,
      lots: [
        { kind: "gifted", cents: 50, expiresInDays: -1 },
        { kind: "purchased", cents: 100, expiresInDays: 30 },
      ],
    });
    // Lots say 150 but the balance was already reduced to 100 by hand.
    await m.ledger.getUserCreditBreakdown(id);
    const s = await expectConsistent(id);
    expect(s.u.creditBalanceCents).toBeGreaterThanOrEqual(0);
  });

  test("breakdown for a user in debt reports zero, not negative", async () => {
    const id = await mkUser({ balance: -40 });
    const b = await m.ledger.getUserCreditBreakdown(id);
    expect(b.totalBalanceCents).toBe(0);
    await expectConsistent(id);
  });

  test("reading the breakdown twice is stable", async () => {
    const id = await mkUser({
      balance: 400,
      plan: "pro",
      pool: 300,
      anchor: daysFromNow(-2),
      txs: [
        { type: "subscription_grant", amount: 300 },
        { type: "topup", amount: 100 },
      ],
    });
    const a = await m.ledger.getUserCreditBreakdown(id);
    const b = await m.ledger.getUserCreditBreakdown(id);
    expect(b).toEqual(a);
    const { eq } = m.drizzle;
    const lots = await m.db
      .select()
      .from(m.schema.creditLots)
      .where(eq(m.schema.creditLots.userId, id));
    expect(lots.length).toBeLessThanOrEqual(3);
  });
});
