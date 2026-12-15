import { tool } from "ai";
import { z } from "zod";

export const schemaValidateInputSchema = z.object({
  action: z.enum(["validate", "infer_schema"]),
  data: z.unknown(),
  schema: z.record(z.string(), z.unknown()).optional(),
});

export type SchemaValidateInput = z.infer<typeof schemaValidateInputSchema>;

function inferSchema(value: unknown, depth = 0): Record<string, unknown> {
  if (depth > 5) return { type: "any" };
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return {
      type: "array",
      items: value.length > 0 ? inferSchema(value[0], depth + 1) : {},
    };
  }
  if (typeof value === "object") {
    const props: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).slice(0, 40);
    for (const k of keys) {
      props[k] = inferSchema((value as Record<string, unknown>)[k], depth + 1);
    }
    return { type: "object", properties: props, required: keys };
  }
  return { type: typeof value };
}

function validateNode(
  data: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  if (errors.length >= 25) return;
  const expectedType = schema.type;
  if (typeof expectedType === "string") {
    const actualType =
      data === null ? "null" : Array.isArray(data) ? "array" : typeof data;
    if (
      expectedType === "integer"
        ? typeof data !== "number" || !Number.isInteger(data)
        : actualType !== expectedType
    ) {
      errors.push(`${path}: expected ${expectedType}, got ${actualType}`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(data)) {
    errors.push(`${path}: value not in enum [${schema.enum.join(", ")}]`);
  }
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !(reqKey in obj)) {
          errors.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === "object") {
      for (const [k, sub] of Object.entries(
        schema.properties as Record<string, unknown>,
      )) {
        if (k in obj && sub && typeof sub === "object") {
          validateNode(
            obj[k],
            sub as Record<string, unknown>,
            `${path}.${k}`,
            errors,
          );
        }
      }
    }
  }
  if (Array.isArray(data) && schema.items && typeof schema.items === "object") {
    data.slice(0, 50).forEach((item, idx) => {
      validateNode(
        item,
        schema.items as Record<string, unknown>,
        `${path}[${idx}]`,
        errors,
      );
    });
  }
}

export const schemaValidateTool = tool({
  description:
    "Sandbox-free JSON Schema validator and schema inferrer for verifying API payloads, webhooks, and structured outputs.",
  inputSchema: schemaValidateInputSchema,
  execute: async ({ action, data, schema }) => {
    if (action === "infer_schema") {
      return { ok: true, schema: inferSchema(data) };
    }
    if (!schema) {
      return { ok: false, error: "schema is required for validate action" };
    }
    const errors: string[] = [];
    validateNode(data, schema, "$", errors);
    return {
      ok: errors.length === 0,
      valid: errors.length === 0,
      errorCount: errors.length,
      errors,
    };
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 6000),
  }),
});
