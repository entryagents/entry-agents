import { describe, expect, test } from "bun:test";
import {
  buildDocxBuffer,
  buildIcsContent,
  buildPdfBuffer,
  buildPptxBuffer,
  buildXlsxBuffer,
} from "./ooxml-pdf-builder";

describe("sandbox-free artifact builders", () => {
  test("builds valid ZIP-backed XLSX, DOCX, and PPTX buffers", () => {
    const xlsx = buildXlsxBuffer([
      {
        name: "Summary",
        rows: [
          ["Metric", "Value"],
          ["ARR", 120000],
          ["Total", "=B2*2"],
        ],
      },
    ]);
    expect(xlsx.subarray(0, 2).toString("utf8")).toBe("PK");
    expect(xlsx.length).toBeGreaterThan(200);

    const docx = buildDocxBuffer({
      title: "Weekly Brief",
      sections: [
        {
          heading: "Highlights",
          paragraphs: ["Revenue grew 18%."],
          bullets: ["Item A"],
        },
      ],
    });
    expect(docx.subarray(0, 2).toString("utf8")).toBe("PK");

    const pptx = buildPptxBuffer({
      title: "Q4 Deck",
      slides: [{ title: "Slide 1", bullets: ["Point 1", "Point 2"] }],
    });
    expect(pptx.subarray(0, 2).toString("utf8")).toBe("PK");
  });

  test("builds valid PDF and ICS artifacts", () => {
    const pdf = buildPdfBuffer({
      title: "Audit Report",
      sections: [{ heading: "Findings", paragraphs: ["All checks passed."] }],
    });
    expect(pdf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(pdf.toString("utf8")).toContain("%%EOF");

    const ics = buildIcsContent({
      calendarName: "Release Milestones",
      events: [
        {
          summary: "Launch v2",
          startIso: "2026-06-10T14:00:00Z",
          endIso: "2026-06-10T15:00:00Z",
        },
      ],
    });
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("SUMMARY:Launch v2");
    expect(ics).toContain("END:VCALENDAR");
  });
});
