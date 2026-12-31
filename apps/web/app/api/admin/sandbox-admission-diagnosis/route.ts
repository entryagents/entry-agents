import { and, eq, ne, or, sql } from "drizzle-orm";
import { inspectExistingBoxdMachine } from "@entry-agents/sandbox";
import { db } from "@/lib/db/client";
import { getOverdueRetainedBoxdMachineCount } from "@/lib/db/sessions";
import { sandboxAdmissions, sessions } from "@/lib/db/schema";
import { isUserAdmin } from "@/lib/db/users";
import { checkRateLimit, rateLimitKey } from "@/lib/rate-limit";
import { getServerSession } from "@/lib/session/get-server-session";

const response = (body: object, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function readReceipt(userId: string, sessionId: string) {
  const [row] = await db
    .select({
      receipt: {
        id: sandboxAdmissions.id,
        ownerToken: sandboxAdmissions.ownerToken,
        machineName: sandboxAdmissions.machineName,
        status: sandboxAdmissions.status,
        requestedVcpus: sandboxAdmissions.requestedVcpus,
        dispatchEvidence: sandboxAdmissions.dispatchEvidence,
        updatedAt: sandboxAdmissions.updatedAt,
      },
      session: {
        lifecycleVersion: sessions.lifecycleVersion,
        status: sessions.status,
        updatedAt: sessions.updatedAt,
        sandboxProvisioningRunId: sessions.sandboxProvisioningRunId,
        snapshotPointerPresent: sql<boolean>`${sessions.snapshotUrl} is not null`,
      },
    })
    .from(sandboxAdmissions)
    .innerJoin(
      sessions,
      and(
        eq(sessions.id, sandboxAdmissions.sessionId),
        eq(sessions.userId, sandboxAdmissions.userId),
      ),
    )
    .where(
      and(
        eq(sandboxAdmissions.userId, userId),
        eq(sandboxAdmissions.sessionId, sessionId),
      ),
    )
    .limit(1);
  return row;
}

/** Support-only, exact receipt diagnosis. This is deliberately not a
 * recovery/mutation endpoint; provider observations alone cannot settle an
 * ambiguous dispatch or establish that initialization/restore succeeded. */
export async function GET(req: Request) {
  const actor = (await getServerSession())?.user?.id;
  if (!actor || !(await isUserAdmin(actor).catch(() => false)))
    return response({ error: "Unauthorized" }, 401);
  const query = new URL(req.url).searchParams;
  const userId = query.get("userId");
  const sessionId = query.get("sessionId");
  if (!userId || !sessionId || userId.length > 128 || sessionId.length > 128)
    return response({ error: "Exact userId and sessionId required." }, 400);
  const limited = await checkRateLimit({
    key: rateLimitKey(["sandbox-admission-diagnosis", actor]),
    limit: 10,
    windowMs: 60_000,
  });
  if (limited) return limited;
  try {
    const original = await readReceipt(userId, sessionId);
    if (!original) {
      // A terminal capacity refusal may already have released its waiting
      // receipt. Resolve only an existing, exact owner/session pair before
      // returning aggregate metadata; absent/mismatched ownership stays 404.
      const [owned] = await db
        .select({ sessionExists: sql<boolean>`true` })
        .from(sessions)
        .where(and(eq(sessions.userId, userId), eq(sessions.id, sessionId)))
        .limit(1);
      if (!owned) return response({ error: "Receipt not found." }, 404);
      const overdueRetainedBoxdMachineCount =
        await getOverdueRetainedBoxdMachineCount(userId).catch(() => null);
      return response({
        state: "no-receipt",
        overdueRetainedBoxdMachineCount,
      });
    }
    const { receipt, session } = original;
    if (receipt.status === "waiting") {
      // Account-scoped observation to help support distinguish a queued
      // request from retained overdue handles. No mutation, provider call,
      // capacity adjustment, or conclusion that a machine is safe to stop.
      const overdueRetainedBoxdMachineCount =
        await getOverdueRetainedBoxdMachineCount(userId).catch(() => null);
      return response({
        state: "waiting",
        recoveryRequired: false,
        overdueRetainedBoxdMachineCount,
      });
    }
    const base = {
      state: receipt.status,
      recoveryRequired: true,
      safeToRelease: false,
      safeToPublish: false,
      requestedVcpus: receipt.requestedVcpus,
      provisioningRunPresent: Boolean(session.sandboxProvisioningRunId),
      snapshotPointerPresent: session.snapshotPointerPresent,
      // A dispatch/candidate receipt is not settlement or restore proof.
      dispatchProofAvailable: false,
      recordedPhase: receipt.dispatchEvidence?.phase ?? "legacy-unknown",
      candidateReceiptAvailable: Boolean(receipt.dispatchEvidence?.candidate),
      originatingRunRecorded: Boolean(receipt.dispatchEvidence?.originRunId),
    };
    if (!receipt.machineName || !receipt.ownerToken)
      return response({ ...base, observation: "receipt-incomplete" });
    let machine: Awaited<ReturnType<typeof inspectExistingBoxdMachine>>;
    try {
      machine = await inspectExistingBoxdMachine(receipt.machineName);
    } catch {
      return response({ ...base, observation: "lookup-unavailable" });
    }
    let aliasConflict = false;
    if (machine.found) {
      // A boolean only: never return another session's identity or metadata.
      const [alias] = await db
        .select({ exists: sql<boolean>`true` })
        .from(sessions)
        .where(
          and(
            ne(sessions.id, sessionId),
            sql`${sessions.sandboxState}->>'type' = 'boxd'`,
            or(
              sql`${sessions.sandboxState}->>'machineName' = ${receipt.machineName}`,
              sql`${sessions.sandboxState}->>'machineId' = ${machine.id}`,
            ),
          ),
        )
        .limit(1);
      const [otherReceipt] = await db
        .select({ exists: sql<boolean>`true` })
        .from(sandboxAdmissions)
        .where(
          and(
            ne(sandboxAdmissions.id, receipt.id),
            eq(sandboxAdmissions.machineName, receipt.machineName),
          ),
        )
        .limit(1);
      aliasConflict = Boolean(alias || otherReceipt);
    }
    const current = await readReceipt(userId, sessionId);
    if (
      !current ||
      current.receipt.id !== receipt.id ||
      current.receipt.ownerToken !== receipt.ownerToken ||
      current.receipt.updatedAt.getTime() !== receipt.updatedAt.getTime() ||
      current.receipt.status !== receipt.status ||
      current.session.lifecycleVersion !== session.lifecycleVersion ||
      current.session.status !== session.status ||
      current.session.updatedAt.getTime() !== session.updatedAt.getTime() ||
      current.session.sandboxProvisioningRunId !==
        session.sandboxProvisioningRunId ||
      current.session.snapshotPointerPresent !== session.snapshotPointerPresent
    )
      return response(
        { observation: "changed-during-lookup", retry: true },
        409,
      );

    const observation = !machine.found
      ? "absent-at-lookup-only"
      : aliasConflict
        ? "alias-conflict"
        : !machine.id ||
            machine.name !== receipt.machineName ||
            machine.vcpus !== receipt.requestedVcpus
          ? "identity-or-size-mismatch"
          : "matching-provider-object-initialization-unverified";
    return response({ ...base, observation });
  } catch {
    return response({ error: "Admission diagnosis unavailable." }, 503);
  }
}
