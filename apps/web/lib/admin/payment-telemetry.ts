import "server-only";

import { desc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { billingWebhookEvents, users } from "@/lib/db/schema";
import {
  aggregatePaymentTelemetry,
  type AdminPaymentTelemetry,
} from "./payment-telemetry-model";

export type {
  AdminPaymentTelemetry,
  PaymentBreakdownRow,
  RecentPaymentRow,
} from "./payment-telemetry-model";

export async function getAdminPaymentTelemetry(): Promise<AdminPaymentTelemetry> {
  const [eventRows, userRows] = await Promise.all([
    db
      .select({
        id: billingWebhookEvents.id,
        createdAt: billingWebhookEvents.processedAt,
        payload: billingWebhookEvents.payload,
      })
      .from(billingWebhookEvents)
      .where(eq(billingWebhookEvents.eventType, "collection.succeeded"))
      .orderBy(desc(billingWebhookEvents.processedAt))
      .limit(200)
      .catch((err) => {
        console.error(
          "[admin/payment-telemetry] Failed to query billing events:",
          err,
        );
        return [];
      }),
    db
      .select({
        id: users.id,
        username: users.username,
        email: users.email,
      })
      .from(users)
      .limit(500)
      .catch(() => []),
  ]);

  const userLookup = new Map(
    userRows.map((u) => [u.id, { username: u.username, email: u.email }]),
  );

  return aggregatePaymentTelemetry(eventRows, userLookup);
}
