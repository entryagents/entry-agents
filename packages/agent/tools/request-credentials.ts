import { tool } from "ai";
import { z } from "zod";

export const credentialFieldSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Z][A-Z0-9_]*$/, "Use UPPER_SNAKE_CASE env var names")
    .describe(
      "Env var key to save in the user's encrypted Secrets vault (e.g. X_EMAIL, X_PASSWORD, STRIPE_SECRET_KEY)",
    ),
  label: z
    .string()
    .min(1)
    .max(80)
    .describe("Short human-readable label (e.g. Email, Password, API Key)"),
  secret: z
    .boolean()
    .default(true)
    .describe("Mask input as password when true"),
  placeholder: z.string().max(120).optional(),
});

export const requestCredentialsInputSchema = z.object({
  service: z
    .string()
    .min(1)
    .max(80)
    .describe("Service or site name (e.g. X, Stripe, Rimbra, Vercel)"),
  reason: z
    .string()
    .min(1)
    .max(240)
    .describe(
      "Brief 1-sentence explanation of why these credentials are needed",
    ),
  fields: z
    .array(credentialFieldSchema)
    .min(1)
    .max(6)
    .describe(
      "Credential fields to collect securely into the user's encrypted vault",
    ),
});

export type RequestCredentialsInput = z.infer<
  typeof requestCredentialsInputSchema
>;

export const requestCredentialsTool = tool({
  description:
    "Request login credentials or API keys from the user via a secure masked card in chat. Values are saved directly to the user's encrypted API Keys / Secrets vault and injected as sandbox environment variables — never pasted into chat history. Use this whenever you need credentials to sign into a site or call an API.",
  inputSchema: requestCredentialsInputSchema,
  execute: async (input) => {
    return {
      status: "awaiting_credentials" as const,
      service: input.service,
      reason: input.reason,
      keys: input.fields.map((f) => f.key),
      message: `Waiting for the user to securely save ${input.fields.map((f) => f.key).join(", ")} to their encrypted Secrets vault.`,
    };
  },
});
