import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildUiCoverageRegistry,
  checkUiCoverageRegistry,
} from "./ui-coverage";

const committed = JSON.parse(
  readFileSync(
    new URL("../../../docs/ui-coverage-registry.json", import.meta.url),
    "utf8",
  ),
) as ReturnType<typeof buildUiCoverageRegistry>;

describe("checked web UI coverage inventory", () => {
  test("exact source registry and required state profiles match at this revision", () => {
    expect(() => checkUiCoverageRegistry(committed)).not.toThrow();
    expect(committed.counts.pages).toBeGreaterThan(0);
    expect(committed.counts.routeFiles).toBe(
      committed.routeGroups.flatMap((group) => group.sourceFiles).length,
    );
    expect(committed.counts.componentFiles).toBe(
      committed.componentGroups.flatMap((group) => group.sourceFiles).length,
    );
  });

  test("no duplicate core source entries; all category members are known", () => {
    const routes = committed.routeGroups.flatMap((group) => group.sourceFiles);
    const components = committed.componentGroups.flatMap(
      (group) => group.sourceFiles,
    );
    const all = [...routes, ...components];
    expect(new Set(all).size).toBe(all.length);
    for (const category of Object.values(committed.categories)) {
      expect(new Set(category.sourceFiles).size).toBe(
        category.sourceFiles.length,
      );
      expect(category.sourceFiles.every((path) => all.includes(path))).toBe(
        true,
      );
      expect(category.sourceFiles.length).toBeGreaterThan(0);
    }
    expect(committed.categories.rail.tabIds).toEqual([
      "review",
      "files",
      "preview",
      "terminal",
      "deploy",
      "tasks",
      "context",
      "agents",
    ]);
    expect(
      committed.categories.dialogs.detectedHosts.some(
        (host) =>
          host.sourceFile === "components/billing/upgrade-limit-modal.tsx" &&
          host.markers.includes("Dialog"),
      ),
    ).toBe(true);
  });

  test("new actual route, renderer and modal files cannot silently bypass the registry", () => {
    const root = mkdtempSync(join(tmpdir(), "entry-ui-registry-"));
    const write = (path: string, source = "") => {
      const parent = path.slice(0, path.lastIndexOf("/"));
      mkdirSync(join(root, parent), { recursive: true });
      writeFileSync(join(root, path), source);
    };
    try {
      write("app/page.tsx");
      write("app/chats/[chatId]/page.tsx");
      write("components/nested/page.tsx");
      write("components/nested/error.tsx");
      write(
        "app/sessions/[sessionId]/chats/[chatId]/workspace/rail-tabs.ts",
        '{ id: "review", label: "Review" }',
      );
      write("components/example.tsx");
      const baseline = buildUiCoverageRegistry(root);
      expect(
        baseline.routeGroups.flatMap((group) => group.sourceFiles).sort(),
      ).toEqual(["app/chats/[chatId]/page.tsx", "app/page.tsx"]);
      expect(
        baseline.componentGroups.flatMap((group) => group.sourceFiles),
      ).toContain("components/nested/page.tsx");
      expect(
        baseline.componentGroups.flatMap((group) => group.sourceFiles),
      ).toContain("components/nested/error.tsx");
      expect(() => checkUiCoverageRegistry(baseline, root)).not.toThrow();
      // Alternate Next route extensions must also be detected.
      write("app/chats/view/layout.jsx");
      expect(() => checkUiCoverageRegistry(baseline, root)).toThrow(
        "registry drift",
      );
      const withRoute = buildUiCoverageRegistry(root);
      write("components/new-ordinary-component.tsx");
      expect(() => checkUiCoverageRegistry(withRoute, root)).toThrow(
        "registry drift",
      );
      const withComponent = buildUiCoverageRegistry(root);
      write("components/tool-call/renderers/example-renderer.tsx");
      expect(() => checkUiCoverageRegistry(withComponent, root)).toThrow(
        "registry drift",
      );
      const withRenderer = buildUiCoverageRegistry(root);
      write(
        "components/example.tsx",
        "export const Example = () => <Dialog />;",
      );
      expect(() => checkUiCoverageRegistry(withRenderer, root)).toThrow(
        "registry drift",
      );
      write("app/future-route/page.js");
      expect(() => buildUiCoverageRegistry(root)).toThrow("Unclassified route");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("missing and fabricated route or component entries fail the gate", () => {
    for (const kind of ["routeGroups", "componentGroups"] as const) {
      const missing = structuredClone(committed);
      missing[kind][0]!.sourceFiles.pop();
      expect(() => checkUiCoverageRegistry(missing)).toThrow("registry drift");
      const extra = structuredClone(committed);
      extra[kind][0]!.sourceFiles.push("app/nonexistent-fixture.tsx");
      expect(() => checkUiCoverageRegistry(extra)).toThrow("registry drift");
    }
  });

  test("missing or invented scenarios and false fixture claims fail the gate", () => {
    const missing = structuredClone(committed);
    missing.routeGroups[0]!.requiredScenarios = [];
    expect(() => checkUiCoverageRegistry(missing)).toThrow("registry drift");
    const invented = structuredClone(committed);
    invented.componentGroups[0]!.requiredScenarios = ["invented.status"];
    expect(() => checkUiCoverageRegistry(invented)).toThrow("registry drift");
    const falseClaim = structuredClone(committed);
    Object.assign(falseClaim.categories.rail.verification, {
      status: "verified",
      fixturePath: "not-real.tsx",
    });
    expect(() => checkUiCoverageRegistry(falseClaim)).toThrow("registry drift");
    for (const group of [
      ...committed.routeGroups,
      ...committed.componentGroups,
      ...Object.values(committed.categories),
    ]) {
      expect(group.verification).toEqual({
        status: "inventory-only",
        fixturePath: null,
      });
      expect(group.requiredScenarios.length).toBeGreaterThan(0);
    }
    expect(committed.legacyDesktop.status).toBe(
      "excluded-legacy-replacement-planned",
    );
  });
});
