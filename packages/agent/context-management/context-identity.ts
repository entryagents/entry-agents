import { createHash } from "node:crypto";
import { asSchema, type ToolSet, type ModelMessage } from "ai";

export type PreparedContextGuard = {
  /** Optional snapshot from the previous segment; never trust it without matching identity. */
  expectedFingerprint?: string;
  candidateMessages?: ModelMessage[];
  onPrepared: (result: {
    fingerprint?: string;
    usedCandidate: boolean;
  }) => void;
};

type ContextIdentityInput = {
  gatewayBaseUrl?: string;
  /** Set only by the gateway operator when upstream continuation identity is stable. */
  routeIdentity?: string;
  deploymentRevision?: string;
  modelId?: string;
  provider?: string;
  providerOptions?: unknown;
  modelSpecificationVersion?: string;
  samplingOptions?: unknown;
  policyOptions?: unknown;
  system: unknown;
  tools: ToolSet;
  maxOutputTokens?: number;
};

const allowedFingerprint = /^[a-f0-9]{64}$/;
export function isContextFingerprint(value: unknown): value is string {
  return typeof value === "string" && allowedFingerprint.test(value);
}

// Do not allow secrets or unknown unserializable values into the fingerprint.
function canonicalize(
  value: unknown,
  ancestors = new Set<object>(),
  rejectCredentials = false,
): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || value === null || ancestors.has(value)) {
    throw new Error("Unknown context identity material");
  }
  const next = new Set(ancestors).add(value);
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item, next, rejectCredentials));
  }
  if (
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  ) {
    throw new Error("Unknown context identity object");
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, val]) => {
        if (
          rejectCredentials &&
          /^(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret|credential|bearer)$/i.test(
            key,
          )
        ) {
          throw new Error("Credential fields cannot identify context");
        }
        return [key, canonicalize(val, next, rejectCredentials)];
      }),
  );
}

/** Hash only actual configured endpoint/route identity, model, settings and prepared tool schemas. */
export async function buildPreparedContextFingerprint(
  input: ContextIdentityInput,
): Promise<string | undefined> {
  try {
    if (
      !input.gatewayBaseUrl ||
      !input.routeIdentity ||
      !input.deploymentRevision ||
      !input.modelId ||
      !input.provider
    ) {
      return undefined;
    }
    // Explicit stable route identity is required because upstream routing is
    // opaque to Entry's public gateway catalog. A model alias is insufficient.
    if (
      !/^[a-zA-Z0-9._:/@-]{1,160}$/.test(input.routeIdentity) ||
      !/^[a-zA-Z0-9._:/@-]{1,160}$/.test(input.deploymentRevision)
    )
      return undefined;
    const endpoint = new URL(input.gatewayBaseUrl);
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      return undefined;
    const tools = [];
    for (const [name, definition] of Object.entries(input.tools)) {
      const tool = definition as Record<string, unknown>;
      if (!tool.inputSchema) return undefined;
      // Keep the genuine tool array order: exact cacheable wire prefix depends
      // on presentation order even though the JSON object key order does not.
      const inputSchema = await asSchema(definition.inputSchema).jsonSchema;
      const outputSchema = definition.outputSchema
        ? await asSchema(definition.outputSchema).jsonSchema
        : null;
      tools.push({
        name,
        type: tool.type ?? "function",
        description: definition.description ?? null,
        inputSchema,
        outputSchema,
        providerOptions: canonicalize(
          tool.providerOptions ?? null,
          new Set(),
          true,
        ),
        id: tool.id ?? null,
        args: canonicalize(tool.args ?? null, new Set(), true),
      });
    }
    const prepared = canonicalize({
      version: 1,
      endpoint: endpoint.toString(),
      routeIdentity: input.routeIdentity,
      deploymentRevision: input.deploymentRevision,
      modelId: input.modelId,
      provider: input.provider,
      modelSpecificationVersion: input.modelSpecificationVersion ?? null,
      samplingOptions: canonicalize(
        input.samplingOptions ?? null,
        new Set(),
        true,
      ),
      policyOptions: canonicalize(input.policyOptions ?? null, new Set(), true),
      providerOptions: canonicalize(
        input.providerOptions ?? null,
        new Set(),
        true,
      ),
      system: input.system,
      tools,
      maxOutputTokens: input.maxOutputTokens ?? null,
    });
    return createHash("sha256").update(JSON.stringify(prepared)).digest("hex");
  } catch {
    return undefined;
  }
}

export function selectPreparedContinuation(
  guard: PreparedContextGuard,
  fingerprint: string | undefined,
): ModelMessage[] | undefined {
  const usedCandidate =
    isContextFingerprint(fingerprint) &&
    isContextFingerprint(guard.expectedFingerprint) &&
    guard.expectedFingerprint === fingerprint &&
    Boolean(guard.candidateMessages?.length);
  guard.onPrepared({ ...(fingerprint ? { fingerprint } : {}), usedCandidate });
  return usedCandidate ? guard.candidateMessages : undefined;
}
