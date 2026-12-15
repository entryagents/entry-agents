import { tool } from "ai";
import { z } from "zod";
import type { AgentContext } from "../types";

export const automationMemoryInputSchema = z.object({
  action: z.enum(["get", "set", "delete", "list_keys", "diff_set"]),
  key: z.string().min(1).max(120).optional(),
  value: z.unknown().optional(),
  items: z
    .array(z.string())
    .max(500)
    .optional()
    .describe(
      "For diff_set: candidate IDs/URLs to compare against previously stored set; returns only NEW items and updates stored set.",
    ),
});

export type AutomationMemoryInput = z.infer<typeof automationMemoryInputSchema>;

export const automationMemoryTool = tool({
  description:
    "Persistent cross-run key-value memory for Automations. Use get/set/list_keys/delete or diff_set to remember seen URLs, PRs, metrics, or snapshots across scheduled runs so you only report what is NEW.",
  inputSchema: automationMemoryInputSchema,
  execute: async (input, { experimental_context }) => {
    const ctx = experimental_context as AgentContext | undefined;
    const store = ctx?.automationMemory;
    if (!store) {
      return {
        ok: false,
        error: "automation_memory is only available inside an Automation run.",
      };
    }

    if (input.action === "list_keys") {
      const keys = await store.listKeys();
      return { ok: true, keys };
    }

    if (!input.key) {
      return { ok: false, error: "key is required for this action." };
    }

    if (input.action === "get") {
      const value = await store.get(input.key);
      return { ok: true, key: input.key, found: value !== undefined, value };
    }

    if (input.action === "set") {
      const serialized = JSON.stringify(input.value ?? null);
      if (serialized.length > 64_000) {
        return { ok: false, error: "Memory value exceeds 64KB limit." };
      }
      await store.set(input.key, input.value ?? null);
      return { ok: true, key: input.key, storedBytes: serialized.length };
    }

    if (input.action === "delete") {
      await store.delete(input.key);
      return { ok: true, key: input.key, deleted: true };
    }

    const incoming = input.items ?? [];
    const prevRaw = await store.get(input.key);
    const prevSet = new Set<string>(
      Array.isArray(prevRaw) ? prevRaw.map((v) => String(v)) : [],
    );
    const added = incoming.filter((id) => !prevSet.has(id));
    const merged = Array.from(new Set([...prevSet, ...incoming])).slice(-1000);
    await store.set(input.key, merged);
    return {
      ok: true,
      key: input.key,
      newCount: added.length,
      totalTracked: merged.length,
      newItems: added,
    };
  },
  toModelOutput: ({ output }) => ({
    type: "text" as const,
    value: JSON.stringify(output).slice(0, 6000),
  }),
});
