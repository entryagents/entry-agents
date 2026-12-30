import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

// Review-time inventory, not a runtime admission fence. A new SDK start
// changes the deployment drain/recovery contract and requires classification.
// This inventories the current literal import/call convention; it does not
// purport to prove absence of arbitrary indirect or dynamically built calls.
const inventory: Record<string, [number, string[]]> = {
  "app/api/chat/[chatId]/stop/route.ts": [1, []],
  "app/api/chat/[chatId]/stream/route.ts": [1, []],
  "app/api/chat/route.ts": [4, ["runAgentWorkflow"]],
  "app/api/sessions/[sessionId]/chats/route.ts": [1, ["runAgentWorkflow"]],
  "app/api/sessions/route.ts": [1, ["runAgentWorkflow"]],
  "app/workflows/automation-scheduler.ts": [1, ["automationSchedulerWorkflow"]],
  "app/workflows/chat-batch-steps.ts": [1, []],
  "app/workflows/chat-post-finish.ts": [
    4,
    ["runAgentWorkflow", "runAgentWorkflow"],
  ],
  "app/workflows/chat.ts": [1, []],
  "instrumentation.ts": [1, []],
  "lib/automations/runner.ts": [1, ["runAgentWorkflow", "runAgentWorkflow"]],
  "lib/automations/scheduler-control.ts": [1, ["automationSchedulerWorkflow"]],
  "lib/db/segment-handoff-intent.ts": [1, []],
  "lib/sandbox/archive-sandbox-kick.ts": [1, ["archiveSandboxStopWorkflow"]],
  "lib/sandbox/legacy-deleted-reference-schedule.ts": [
    1,
    ["archiveSandboxStopWorkflow"],
  ],
  "lib/sandbox/lifecycle-kick.ts": [1, ["sandboxLifecycleWorkflow"]],
  "lib/sandbox/provisioning-kick.ts": [1, ["sandboxProvisioningWorkflow"]],
  "lib/sandbox/provisioning-run-recovery.ts": [1, []],
  "lib/sandbox/verified-cleanup-maintenance-schedule.ts": [
    1,
    ["archiveSandboxStopWorkflow"],
  ],
  "lib/sandbox/workspace-autosave-kick.ts": [1, ["workspaceAutosaveWorkflow"]],
  "lib/workflow-run-recovery.ts": [1, []],
};

function isWorkflowApi(node: ts.Node | undefined): boolean {
  return !!node && ts.isStringLiteralLike(node) && node.text === "workflow/api";
}
function inspect(path: string, content: string) {
  const source = ts.createSourceFile(
    path,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  let imports = 0;
  const starts: string[] = [];
  const unsupported: string[] = [];
  function visit(node: ts.Node) {
    if (
      ts.isImportDeclaration(node) &&
      isWorkflowApi(node.moduleSpecifier) &&
      !node.importClause?.isTypeOnly
    ) {
      imports++;
      const binding = node.importClause?.namedBindings;
      if (!binding || ts.isNamespaceImport(binding))
        unsupported.push("non-named workflow/api import");
      else if (
        binding.elements.some(
          (e) =>
            (e.propertyName?.text === "start" && e.name.text !== "start") ||
            (!e.propertyName && e.name.text === "start" && e.isTypeOnly),
        )
      )
        unsupported.push("unsupported start binding");
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      isWorkflowApi(node.moduleReference.expression)
    )
      unsupported.push("workflow/api import-equals");
    if (
      ts.isExportDeclaration(node) &&
      isWorkflowApi(node.moduleSpecifier) &&
      !node.isTypeOnly
    )
      unsupported.push("workflow/api re-export");
    if (ts.isCallExpression(node)) {
      if (isWorkflowApi(node.arguments[0])) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) imports++;
        else if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === "require"
        )
          unsupported.push("workflow/api require");
      }
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "start"
      ) {
        const target = node.arguments[0];
        if (target && ts.isIdentifier(target)) starts.push(target.text);
        else unsupported.push("unclassified start target");
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "start"
    )
      unsupported.push("start assigned to another binding");
    if (
      ts.isCallExpression(node) &&
      node.arguments.some((arg) => ts.isIdentifier(arg) && arg.text === "start")
    )
      unsupported.push("start passed as a callable value");
    if (ts.isPropertyAccessExpression(node) && node.name.text === "start")
      unsupported.push("indirect start access");
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "start"
    )
      unsupported.push("indirect start access");
    if (
      ts.isBindingElement(node) &&
      node.propertyName &&
      (ts.isIdentifier(node.propertyName) ||
        ts.isStringLiteralLike(node.propertyName)) &&
      node.propertyName.text === "start" &&
      (!ts.isIdentifier(node.name) || node.name.text !== "start")
    )
      unsupported.push("aliased start binding");
    ts.forEachChild(node, visit);
  }
  visit(source);
  // Other modules can contain ordinary calls such as server.start(); they
  // are not Workflow API calls under the reviewed literal import convention.
  return imports || unsupported.some((s) => s.startsWith("workflow/api"))
    ? { imports, starts, unsupported }
    : null;
}

const webRoot = resolve(import.meta.dir, "../..");
function* productionFiles(root: string): Generator<string> {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (
        !entry.name.startsWith(".") &&
        ![
          "node_modules",
          "dist",
          "coverage",
          "fixtures",
          "__fixtures__",
          "__tests__",
        ].includes(entry.name)
      )
        yield* productionFiles(path);
    } else if (
      entry.isFile() &&
      /\.[cm]?[jt]sx?$/.test(entry.name) &&
      !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    )
      yield path;
  }
}

describe("Workflow release admission source inventory", () => {
  test("all direct SDK launch sites are classified for the release fence", () => {
    const actual: Record<string, [number, string[]]> = {};
    const unexpected: string[] = [];
    for (const path of productionFiles(webRoot)) {
      const content = readFileSync(path, "utf8");
      if (!content.includes("workflow/api")) continue;
      const observed = inspect(path, content);
      if (!observed) continue;
      const name = relative(webRoot, path).replaceAll("\\", "/");
      actual[name] = [observed.imports, observed.starts];
      unexpected.push(
        ...observed.unsupported.map((reason) => `${name}: ${reason}`),
      );
    }
    expect(unexpected).toEqual([]);
    expect(actual).toEqual(inventory);
    expect(
      Object.values(actual).reduce((sum, [, starts]) => sum + starts.length, 0),
    ).toBe(15);
  });

  test("recognizes static, dynamic and Promise.all launch forms, not comments or ordinary calls", () => {
    expect(
      inspect(
        "fixture.ts",
        `import {start} from "workflow/api"; await start(normalWorkflow, []);`,
      ),
    ).toEqual({ imports: 1, starts: ["normalWorkflow"], unsupported: [] });
    expect(
      inspect(
        "fixture.ts",
        `const [{start}] = await Promise.all([import("workflow/api")]); start(maintenanceWorkflow, []);`,
      ),
    ).toEqual({ imports: 1, starts: ["maintenanceWorkflow"], unsupported: [] });
    expect(
      inspect(
        "fixture.ts",
        `// import {start} from "workflow/api";\nclient.start();`,
      ),
    ).toBeNull();
  });

  test.each([
    [
      `import * as api from "workflow/api"; api.start(workflow, [])`,
      "non-named workflow/api import",
    ],
    [
      `import {start as launch} from "workflow/api"; launch(workflow, [])`,
      "unsupported start binding",
    ],
    [
      `const {start: launch} = await import("workflow/api"); launch(workflow, [])`,
      "aliased start binding",
    ],
    [`export {start} from "workflow/api"`, "workflow/api re-export"],
    [`const api = require("workflow/api")`, "workflow/api require"],
    [
      `import api = require("workflow/api"); api.start(workflow, [])`,
      "workflow/api import-equals",
    ],
    [
      `const {"start": launch} = await import("workflow/api"); launch(workflow, [])`,
      "aliased start binding",
    ],
    [
      `import {start} from "workflow/api"; start(resolveWorkflow(), [])`,
      "unclassified start target",
    ],
    [
      `import {start} from "workflow/api"; const launch = start; launch(workflow, [])`,
      "start assigned to another binding",
    ],
    [
      `import {start} from "workflow/api"; register(start)`,
      "start passed as a callable value",
    ],
  ])("flags launch forms requiring new review: %s", (source, issue) => {
    expect(inspect("fixture.ts", source)?.unsupported).toContain(issue);
  });
});
