import { z } from "zod";

export const PREVIEW_CHANNEL = "entry-preview";

const consoleSchema = z.object({
  type: z.literal("console"),
  level: z.enum(["log", "info", "warn", "error", "debug"]),
  text: z.string(),
  at: z.number(),
});
const errorSchema = z.object({
  type: z.literal("error"),
  text: z.string(),
  at: z.number(),
});
const networkSchema = z.object({
  type: z.literal("network"),
  method: z.string(),
  url: z.string(),
  status: z.number(),
  ms: z.number(),
  at: z.number(),
  failed: z.boolean().optional(),
});
const readySchema = z.object({
  type: z.literal("ready"),
  title: z.string().optional(),
  at: z.number(),
});
const navigateSchema = z.object({
  type: z.literal("navigate"),
  url: z.string(),
});
const pickedSchema = z.object({
  type: z.literal("picked"),
  selector: z.string(),
  tag: z.string(),
  text: z.string(),
  html: z.string(),
  rect: z.object({ w: z.number(), h: z.number() }),
  style: z.object({
    color: z.string(),
    background: z.string(),
    font: z.string(),
  }),
});

export const previewMessageSchema = z.discriminatedUnion("type", [
  consoleSchema,
  errorSchema,
  networkSchema,
  readySchema,
  navigateSchema,
  pickedSchema,
]);

export type PreviewMessage = z.infer<typeof previewMessageSchema>;
export type PickedElement = z.infer<typeof pickedSchema>;

/** Returns a validated bridge message, or null for anything else. */
export function parsePreviewMessage(data: unknown): PreviewMessage | null {
  if (!data || typeof data !== "object") return null;
  if ((data as { channel?: unknown }).channel !== PREVIEW_CHANNEL) return null;
  const parsed = previewMessageSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export function formatPickedForChat(el: PickedElement, url: string): string {
  return [
    `Element on ${url}`,
    `Selector: ${el.selector}`,
    `Size: ${el.rect.w}×${el.rect.h}, color ${el.style.color}, background ${el.style.background}, font ${el.style.font}`,
    el.text ? `Text: ${el.text}` : null,
    "```html",
    el.html,
    "```",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

export function formatErrorForChat(text: string, url: string): string {
  return `Fix this error from ${url}:\n${text}`;
}
