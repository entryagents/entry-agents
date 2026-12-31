import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ENTRY_FONT_ASSETS } from "./entry-font-assets";

describe("vendored entry fonts", () => {
  test("public OFL notices are complete and not startup assets", () => {
    const notices = [
      [
        "geist-font-OFL.txt",
        "1781d2806a07d91c4edf4740b88449fab7d0eadad53f7c351b94cd4d4eb8c00f",
      ],
      [
        "inter-font-OFL.txt",
        "5b9321a4298cfeb6b34354164a1c3afc3db114569984c502b9b35d988fd58c57",
      ],
      [
        "jetbrainsmono-font-OFL.txt",
        "b2fe5e8987594e9ffd1d2ca52a2f5d73eb8335243893c5d6254b5ad69269591d",
      ],
    ] as const;
    const css = readFileSync(
      new URL("entry-fonts.css", import.meta.url),
      "utf8",
    );
    const config = readFileSync(
      new URL("../next.config.ts", import.meta.url),
      "utf8",
    );
    for (const [name, hash] of notices) {
      const publicPath = `/fonts/entry/${name}`;
      const bytes = readFileSync(
        new URL(`../public${publicPath}`, import.meta.url),
      );
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(hash);
      expect(bytes.toString("utf8")).toContain("SIL OPEN FONT LICENSE");
      expect(ENTRY_FONT_ASSETS.some((asset) => asset.path === publicPath)).toBe(
        false,
      );
      expect(css).not.toContain(publicPath);
    }
    // The immutable rule must enumerate the bounded, content-addressed asset paths.
    expect(config).toContain("...ENTRY_FONT_ASSETS.map(({ path }) => ({");
    expect(config).toContain("source: path,");
    expect(config).not.toMatch(/source:\s*["']\/fonts\/entry\//);
  });

  test("local font paths are content-addressed and every face is declared", () => {
    const css = readFileSync(
      new URL("entry-fonts.css", import.meta.url),
      "utf8",
    );
    const paths = ENTRY_FONT_ASSETS.map((asset) => asset.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(css).not.toContain("https://fonts.");
    expect(paths.length).toBe(18);
    let preloadedBytes = 0;
    let totalBytes = 0;

    for (const asset of ENTRY_FONT_ASSETS) {
      const match = /\/fonts\/entry\/[a-z-]+\.([a-f0-9]{64})\.woff2$/.exec(
        asset.path,
      );
      expect(match).not.toBeNull();
      const bytes = readFileSync(
        new URL(`../public${asset.path}`, import.meta.url),
      );
      expect(bytes.subarray(0, 4).toString("ascii")).toBe("wOF2");
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        match?.[1] ?? "",
      );
      expect(css).toContain(asset.path);
      totalBytes += bytes.length;
      if (asset.preload) {
        expect(asset.path).toContain("-latin.");
        preloadedBytes += bytes.length;
      }
    }
    expect(ENTRY_FONT_ASSETS.filter((asset) => asset.preload).length).toBe(3);
    expect(preloadedBytes).toBe(118_172);
    expect(totalBytes).toBe(381_504);
  });
});
