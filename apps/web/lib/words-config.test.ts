import { describe, expect, test } from "bun:test";
import { transformWordsAnchorHtml } from "./words-config";

describe("transformWordsAnchorHtml", () => {
  test("leaves normal external links untouched", () => {
    const html = '<a href="https://example.com">Example</a>';
    expect(transformWordsAnchorHtml(html, true)).toBe(html);
  });

  test("transforms workspace file links into file chips with data-workspace-file", () => {
    const html =
      '<a href="#workspace-file=apps%2Fweb%2Fapp%2Fpage.tsx">page.tsx</a>';
    const result = transformWordsAnchorHtml(html, true);
    expect(result).toContain('data-workspace-file="apps/web/app/page.tsx"');
    expect(result).toContain('title="Open apps/web/app/page.tsx"');
    expect(result).toContain("<bdi>page.tsx</bdi>");
  });

  test("marks non-interactive workspace file links as cursor-default", () => {
    const html = '<a href="#workspace-file=README.md">README.md</a>';
    const result = transformWordsAnchorHtml(html, false);
    expect(result).toContain("cursor-default");
    expect(result).toContain('title="README.md"');
  });

  test("renders real @react-symbols/icons SVGs instead of text badges for common files", () => {
    const files = [
      "index.html",
      "package.json",
      "scripts/main.py",
      "README.md",
      "src/app.tsx",
      "Dockerfile",
      "go.mod",
      "Cargo.toml",
    ];

    const svgs = new Map<string, string>();
    for (const filePath of files) {
      const encoded = encodeURIComponent(filePath);
      const name = filePath.split("/").pop() ?? filePath;
      const html = `<a href="#workspace-file=${encoded}">${name}</a>`;
      const result = transformWordsAnchorHtml(html, true);

      // Must embed an actual SVG icon, never old uppercase text badges
      expect(result).toContain("<svg ");
      expect(result).not.toContain(">HTML</span>");
      expect(result).not.toContain(">JSON</span>");
      expect(result).not.toContain(">PY</span>");
      expect(result).not.toContain(">MD</span>");

      const svgMatch = result.match(/<svg[\s\S]*?<\/svg>/);
      expect(svgMatch).toBeTruthy();
      svgs.set(filePath, svgMatch?.[0] ?? "");
    }

    // Distinct file types should resolve to distinct SVG logos
    expect(svgs.get("index.html")).not.toBe(svgs.get("package.json"));
    expect(svgs.get("scripts/main.py")).not.toBe(svgs.get("README.md"));
  });
});
