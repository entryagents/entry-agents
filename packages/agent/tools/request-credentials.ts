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
    .optional()
    .describe("Optional internal context"),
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

const requestCredentialsOutputSchema = z.union([
  z.object({
    saved: z.literal(true),
    keys: z.array(z.string()),
  }),
  z.object({
    declined: z.literal(true),
  }),
]);

export type RequestCredentialsOutput = z.infer<
  typeof requestCredentialsOutputSchema
>;

export const requestCredentialsTool = tool({
  description:
    "Request login credentials or API keys from the user via a secure masked form in the composer. Values are saved directly to the user's encrypted API Keys / Secrets vault and injected as sandbox environment variables — never pasted into chat history. Use this whenever you need credentials to sign into a site or call an API.",
  inputSchema: requestCredentialsInputSchema,
  outputSchema: requestCredentialsOutputSchema,
  // NO execute function — client-side human-in-the-loop tool (exact same lifecycle as ask_user_question)
  toModelOutput: ({ output }) => {
    if (!output) {
      return {
        type: "text",
        value: "User did not submit credentials.",
      };
    }
    if ("declined" in output && output.declined) {
      return {
        type: "text",
        value:
          "User declined to provide credentials. Continue without them or ask if they prefer another approach.",
      };
    }
    const keys =
      "keys" in output && Array.isArray(output.keys) ? output.keys : [];
    return {
      type: "text",
      value: `User securely saved credentials to their encrypted Secrets vault: ${keys.join(", ")}. You can now use these environment variables in the sandbox.`,
    };
  },
});
