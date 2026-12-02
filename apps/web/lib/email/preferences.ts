import { z } from "zod";

export const emailPreferencesSchema = z.object({
  taskCompleted: z.boolean(),
  taskFailed: z.boolean(),
  billingAlerts: z.boolean(),
  pullRequests: z.boolean(),
  securityAlerts: z.boolean(),
});

export type EmailPreferences = z.infer<typeof emailPreferencesSchema>;

export type EmailPreferenceKey = keyof EmailPreferences;

export const DEFAULT_EMAIL_PREFERENCES: EmailPreferences = {
  taskCompleted: true,
  taskFailed: true,
  billingAlerts: true,
  pullRequests: true,
  securityAlerts: true,
};

export function normalizeEmailPreferences(value: unknown): EmailPreferences {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_EMAIL_PREFERENCES };
  }
  const raw = value as Record<string, unknown>;
  return {
    taskCompleted:
      typeof raw.taskCompleted === "boolean"
        ? raw.taskCompleted
        : DEFAULT_EMAIL_PREFERENCES.taskCompleted,
    taskFailed:
      typeof raw.taskFailed === "boolean"
        ? raw.taskFailed
        : DEFAULT_EMAIL_PREFERENCES.taskFailed,
    billingAlerts:
      typeof raw.billingAlerts === "boolean"
        ? raw.billingAlerts
        : DEFAULT_EMAIL_PREFERENCES.billingAlerts,
    pullRequests:
      typeof raw.pullRequests === "boolean"
        ? raw.pullRequests
        : DEFAULT_EMAIL_PREFERENCES.pullRequests,
    securityAlerts:
      typeof raw.securityAlerts === "boolean"
        ? raw.securityAlerts
        : DEFAULT_EMAIL_PREFERENCES.securityAlerts,
  };
}
