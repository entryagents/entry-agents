import { tool } from "ai";
import { z } from "zod";

export const diagramRenderInputSchema = z.object({
  kind: z.enum(["bar", "line", "kpi_grid", "timeline"]),
  title: z.string().min(1).max(140),
  subtitle: z.string().max(200).optional(),
  items: z
    .array(
      z.object({
        label: z.string().min(1).max(60),
        value: z.number().optional(),
        displayValue: z.string().max(40).optional(),
        delta: z.string().max(40).optional(),
        note: z.string().max(120).optional(),
      }),
    )
    .min(1)
    .max(24),
});

export type DiagramRenderInput = z.infer<typeof diagramRenderInputSchema>;

function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderSvg(input: DiagramRenderInput): string {
  const width = 680;
  const headerH = input.subtitle ? 58 : 42;

  if (input.kind === "kpi_grid") {
    const cols = Math.min(3, input.items.length);
    const rows = Math.ceil(input.items.length / cols);
    const cardW = Math.floor((width - 40 - (cols - 1) * 12) / cols);
    const cardH = 82;
    const height = headerH + rows * (cardH + 12) + 20;
    const cards = input.items
      .map((item, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = 20 + col * (cardW + 12);
        const y = headerH + 8 + row * (cardH + 12);
        const val = item.displayValue ?? String(item.value ?? 0);
        return `<g><rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="10" fill="#18181b" stroke="#27272a"/><text x="${x + 14}" y="${y + 24}" fill="#a1a1aa" font-size="11" font-family="system-ui,sans-serif">${esc(item.label)}</text><text x="${x + 14}" y="${y + 52}" fill="#fafafa" font-size="22" font-weight="700" font-family="system-ui,sans-serif">${esc(val)}</text>${item.delta ? `<text x="${x + 14}" y="${y + 70}" fill="#34d399" font-size="11" font-family="system-ui,sans-serif">${esc(item.delta)}</text>` : ""}</g>`;
      })
      .join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="background:#09090b;border-radius:12px"><text x="20" y="28" fill="#fafafa" font-size="15" font-weight="600" font-family="system-ui,sans-serif">${esc(input.title)}</text>${input.subtitle ? `<text x="20" y="46" fill="#a1a1aa" font-size="11.5" font-family="system-ui,sans-serif">${esc(input.subtitle)}</text>` : ""}${cards}</svg>`;
  }

  if (input.kind === "timeline") {
    const rowH = 44;
    const height = headerH + input.items.length * rowH + 24;
    const rows = input.items
      .map((item, idx) => {
        const y = headerH + 20 + idx * rowH;
        return `<g><circle cx="34" cy="${y}" r="5" fill="#f59e0b"/><text x="52" y="${y + 4}" fill="#fafafa" font-size="12.5" font-weight="600" font-family="system-ui,sans-serif">${esc(item.label)}</text>${item.displayValue ? `<text x="660" y="${y + 4}" text-anchor="end" fill="#a1a1aa" font-size="11" font-family="monospace">${esc(item.displayValue)}</text>` : ""}${item.note ? `<text x="52" y="${y + 20}" fill="#a1a1aa" font-size="11" font-family="system-ui,sans-serif">${esc(item.note)}</text>` : ""}</g>`;
      })
      .join("");
    const lineEnd = headerH + 20 + Math.max(0, input.items.length - 1) * rowH;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="background:#09090b;border-radius:12px"><text x="20" y="28" fill="#fafafa" font-size="15" font-weight="600" font-family="system-ui,sans-serif">${esc(input.title)}</text>${input.subtitle ? `<text x="20" y="46" fill="#a1a1aa" font-size="11.5" font-family="system-ui,sans-serif">${esc(input.subtitle)}</text>` : ""}<line x1="34" y1="${headerH + 20}" x2="34" y2="${lineEnd}" stroke="#3f3f46" stroke-width="2"/>${rows}</svg>`;
  }

  const values = input.items.map((i) => i.value ?? 0);
  const maxVal = Math.max(1, ...values.map((v) => Math.abs(v)));
  const chartTop = headerH + 16;
  const chartH = 180;
  const height = chartTop + chartH + 46;
  const plotW = width - 64;
  const stepX = plotW / Math.max(1, input.items.length);

  if (input.kind === "line") {
    const pts = input.items.map((item, idx) => {
      const x = 36 + idx * stepX + stepX / 2;
      const y =
        chartTop + chartH - ((item.value ?? 0) / maxVal) * (chartH - 16);
      return { x, y, item };
    });
    const polyline = pts
      .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
      .join(" ");
    const dots = pts
      .map(
        (p) =>
          `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="#34d399"/><text x="${p.x.toFixed(1)}" y="${chartTop + chartH + 18}" text-anchor="middle" fill="#a1a1aa" font-size="10" font-family="system-ui,sans-serif">${esc(p.item.label.slice(0, 12))}</text>`,
      )
      .join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="background:#09090b;border-radius:12px"><text x="20" y="28" fill="#fafafa" font-size="15" font-weight="600" font-family="system-ui,sans-serif">${esc(input.title)}</text>${input.subtitle ? `<text x="20" y="46" fill="#a1a1aa" font-size="11.5" font-family="system-ui,sans-serif">${esc(input.subtitle)}</text>` : ""}<polyline fill="none" stroke="#34d399" stroke-width="2.5" points="${polyline}"/>${dots}</svg>`;
  }

  const bars = input.items
    .map((item, idx) => {
      const barW = Math.min(42, Math.max(12, stepX * 0.6));
      const x = 36 + idx * stepX + (stepX - barW) / 2;
      const h = Math.max(4, ((item.value ?? 0) / maxVal) * (chartH - 22));
      const y = chartTop + chartH - h;
      const valText = item.displayValue ?? String(item.value ?? 0);
      return `<g><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="#3b82f6"/><text x="${(x + barW / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" text-anchor="middle" fill="#e4e4e7" font-size="10" font-family="monospace">${esc(valText)}</text><text x="${(x + barW / 2).toFixed(1)}" y="${chartTop + chartH + 18}" text-anchor="middle" fill="#a1a1aa" font-size="10" font-family="system-ui,sans-serif">${esc(item.label.slice(0, 12))}</text></g>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="background:#09090b;border-radius:12px"><text x="20" y="28" fill="#fafafa" font-size="15" font-weight="600" font-family="system-ui,sans-serif">${esc(input.title)}</text>${input.subtitle ? `<text x="20" y="46" fill="#a1a1aa" font-size="11.5" font-family="system-ui,sans-serif">${esc(input.subtitle)}</text>` : ""}${bars}</svg>`;
}

export const diagramRenderTool = tool({
  description:
    "Sandbox-free SVG chart, KPI card grid, and timeline renderer. Renders crisp inline charts in the UI while stripping raw SVG XML from model context.",
  inputSchema: diagramRenderInputSchema,
  execute: async (input) => {
    const svg = renderSvg(input);
    return {
      success: true,
      kind: input.kind,
      title: input.title,
      itemCount: input.items.length,
      svg,
    };
  },
  toModelOutput: ({ output }) => {
    const o = output as { title?: string; kind?: string; itemCount?: number };
    return {
      type: "text" as const,
      value: `Rendered ${o.kind} diagram "${o.title}" (${o.itemCount} items) inline in UI.`,
    };
  },
});
