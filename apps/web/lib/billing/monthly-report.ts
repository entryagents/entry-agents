import "server-only";

import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { creditTransactions } from "@/lib/db/schema";
import { currentReportingMonth } from "./monthly-report-period";

/** Posted customer credit debits, not raw model or sandbox provider costs. */
export async function getMonthlyCreditReport(userId: string, now = new Date()) {
  const { start, end } = currentReportingMonth(now);
  const rows = await db
    .select({
      type: creditTransactions.type,
      cents: sql<number>`coalesce(sum(-${creditTransactions.amountCents}), 0)::int`,
    })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.userId, userId),
        inArray(creditTransactions.type, ["usage_debit", "sandbox_overflow"]),
        gte(creditTransactions.createdAt, start),
        lt(creditTransactions.createdAt, end),
      ),
    )
    .groupBy(creditTransactions.type);
  return {
    userId,
    start: start.toISOString(),
    end: end.toISOString(),
    modelDebitCents: rows.find((r) => r.type === "usage_debit")?.cents ?? 0,
    sandboxDebitCents:
      rows.find((r) => r.type === "sandbox_overflow")?.cents ?? 0,
  };
}
