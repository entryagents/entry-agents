import { fetchBoxdProviderCosts } from "@entry-agents/sandbox";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db/client";
import { creditTransactions, sessions } from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import { getServerSession } from "@/lib/session/get-server-session";
import {
  summarizeBoxdProviderCosts,
  type BoxdCostPresentation,
} from "@/lib/sandbox/boxd-cost-presentation";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

export async function GET() {
  const session = await getServerSession();
  if (
    !session?.user?.id ||
    !(await isUserAdmin(session.user.id).catch(() => false))
  )
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers },
    );

  try {
    const hostingId =
      process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim() || undefined;
    const configured = Boolean(
      hostingId && process.env.ENTRY_BOXD_BILLING_ORG_ID?.trim(),
    );
    const report = configured
      ? await fetchBoxdProviderCosts().catch(() => null)
      : null;
    // If provider is unavailable, report booked customer credits for the same
    // UTC calendar-month-to-date period independently, never zero-fill it.
    const now = new Date();
    const window = report?.window ?? {
      start: new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
      ).toISOString(),
      end: now.toISOString(),
    };
    const retailPromise = db
      .select({
        debitCents: sql<string>`coalesce(sum(-(${creditTransactions.amountCents}::bigint)),0)::text`,
      })
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.type, "sandbox_overflow"),
          lt(creditTransactions.amountCents, 0),
          gte(creditTransactions.createdAt, new Date(window.start)),
          lt(creditTransactions.createdAt, new Date(window.end)),
        ),
      )
      .then((rows) => {
        const cents = Number(rows[0]?.debitCents);
        return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
      })
      .catch(() => null);

    let presentation:
      | (BoxdCostPresentation & { attributionAvailable: boolean })
      | null = null;
    if (report) {
      const rows = await db
        .selectDistinct({
          machineId: sql<string>`${sessions.sandboxState}->>'machineId'`,
          userId: sessions.userId,
        })
        .from(sessions)
        .where(
          and(
            sql`${sessions.sandboxState}->>'type' = 'boxd'`,
            sql`nullif(${sessions.sandboxState}->>'machineId','') is not null`,
          ),
        )
        .limit(5001)
        .catch(() => null);
      const refs = rows && rows.length <= 5000 ? rows : null;
      // Do not silently misclassify all machines when the attribution DB query
      // fails. Preserve provider amounts in unavailable-attribution bucket only.
      if (refs)
        presentation = {
          ...summarizeBoxdProviderCosts(report, refs, hostingId),
          attributionAvailable: true,
        };
      else
        presentation = {
          ...summarizeBoxdProviderCosts(report, [], hostingId),
          attributionAvailable: false,
        };
    }
    const retailDebitCents = await retailPromise;
    return NextResponse.json(
      { provider: presentation, window, retailDebitCents, configured },
      { headers },
    );
  } catch {
    // Never surface provider errors, credentials or raw billing rows.
    return NextResponse.json(
      { error: "Cost telemetry unavailable" },
      { status: 503, headers },
    );
  }
}
