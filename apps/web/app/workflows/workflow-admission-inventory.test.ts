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
  "app/api/chat/route.ts": [3, []],
  "app/api/sessions/[sessionId]/chats/route.ts": [1, []],
  "app/workflows/chat-batch-steps.ts": [1, []],
  "app/workflows/chat-post-finish.ts": [4, []],
  "app/workflows/chat.ts": [1, []],
  "instrumentation.ts": [1, []],
  "lib/automations/runner.ts": [1, []],
  "lib/automations/scheduler-control.ts": [1, []],
  "lib/db/segment-handoff-intent.ts": [1, []],
  "lib/sandbox/lifecycle-kick.ts": [1, []], // retained hook read, not a new start
  "lib/sandbox/provisioning-kick.ts": [1, []],
  "lib/sandbox/provisioning-run-recovery.ts": [1, []],
  "lib/workflow-run-recovery.ts": [1, []],
};

const classified: Record<string, [string, string][]> = {
  "app/api/chat/route.ts": [["startChatIngress", "runAgentWorkflow"]],
  "app/api/sessions/route.ts": [
    ["startSessionInitialChat", "runAgentWorkflow"],
  ],
  "app/api/sessions/[sessionId]/chats/route.ts": [
    ["startSessionChildChat", "runAgentWorkflow"],
  ],
  "app/workflows/chat-post-finish.ts": [
    ["startChatQueuedTurn", "runAgentWorkflow"],
    ["startChatContinuation", "runAgentWorkflow"],
  ],
  "app/workflows/automation-scheduler.ts": [
    ["startAutomationSchedulerSuccessor", "automationSchedulerWorkflow"],
  ],
  "lib/automations/runner.ts": [
    ["startAutomationRun", "runAgentWorkflow"],
    ["startPrReviewRun", "runAgentWorkflow"],
  ],
  "lib/automations/scheduler-control.ts": [
    ["startAutomationSchedulerControl", "automationSchedulerWorkflow"],
  ],
  "lib/sandbox/archive-sandbox-kick.ts": [
    ["startSandboxArchive", "archiveSandboxStopWorkflow"],
  ],
  "lib/sandbox/lifecycle-kick.ts": [
    ["startSandboxLifecycle", "sandboxLifecycleWorkflow"],
  ],
  "lib/sandbox/provisioning-kick.ts": [
    ["startSandboxProvisioning", "sandboxProvisioningWorkflow"],
  ],
  "lib/sandbox/workspace-autosave-kick.ts": [
    ["startWorkspaceCheckpoint", "workspaceAutosaveWorkflow"],
  ],
  "lib/sandbox/legacy-deleted-reference-schedule.ts": [
    ["startLegacyDeletedReferenceReconciliation", "archiveSandboxStopWorkflow"],
  ],
  "lib/sandbox/verified-cleanup-maintenance-schedule.ts": [
    ["startVerifiedCleanupReceiptSettlement", "archiveSandboxStopWorkflow"],
  ],
};
const seam = "lib/release-admission/start.ts";
const aliases = new Set(
  Object.values(classified).flatMap((values) => values.map(([alias]) => alias)),
);
const seamModule = "@/lib/release-admission/start";

function inspectAlias(path: string, content: string) {
  const source = ts.createSourceFile(
    path,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  const bindings: string[] = [];
  const calls: [string, string][] = [];
  const unsupported: string[] = [];
  const isSeam = (node: ts.Node | undefined) =>
    !!node && ts.isStringLiteralLike(node) && node.text === seamModule;
  function binding(pattern: ts.Node | undefined) {
    if (
      !pattern ||
      (!ts.isObjectBindingPattern(pattern) && !ts.isNamedImports(pattern))
    ) {
      unsupported.push("non-named admission alias import");
      return;
    }
    for (const element of pattern.elements) {
      if (
        element.propertyName ||
        !ts.isIdentifier(element.name) ||
        !aliases.has(element.name.text) ||
        (ts.isBindingElement(element) &&
          (element.dotDotDotToken || element.initializer)) ||
        (ts.isImportSpecifier(element) && element.isTypeOnly)
      ) {
        unsupported.push("unsupported admission alias binding");
      } else bindings.push(element.name.text);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && isSeam(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly || node.importClause?.name)
        unsupported.push("unsupported admission import");
      binding(node.importClause?.namedBindings);
    }
    if (ts.isExportDeclaration(node) && isSeam(node.moduleSpecifier))
      unsupported.push("admission alias re-export");
    if (ts.isCallExpression(node) && isSeam(node.arguments[0])) {
      if (node.expression.kind !== ts.SyntaxKind.ImportKeyword)
        unsupported.push("unsupported admission import call");
      else {
        // Direct await import and the exact Promise.all slot form.
        const parent = node.parent;
        if (
          ts.isAwaitExpression(parent) &&
          ts.isVariableDeclaration(parent.parent)
        )
          binding(parent.parent.name);
        else if (
          ts.isArrayLiteralExpression(parent) &&
          ts.isCallExpression(parent.parent) &&
          ts.isPropertyAccessExpression(parent.parent.expression) &&
          ts.isIdentifier(parent.parent.expression.expression) &&
          parent.parent.expression.expression.text === "Promise" &&
          parent.parent.expression.name.text === "all" &&
          ts.isAwaitExpression(parent.parent.parent) &&
          ts.isVariableDeclaration(parent.parent.parent.parent) &&
          ts.isArrayBindingPattern(parent.parent.parent.parent.name)
        ) {
          const slot =
            parent.parent.parent.parent.name.elements[
              parent.elements.indexOf(node)
            ];
          if (slot && ts.isBindingElement(slot)) binding(slot.name);
          else unsupported.push("missing admission Promise.all binding");
        } else unsupported.push("unsupported dynamic admission import");
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      aliases.has(node.expression.text)
    ) {
      const target = node.arguments[0];
      if (target && ts.isIdentifier(target))
        calls.push([node.expression.text, target.text]);
      else unsupported.push("unclassified admission alias target");
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      isSeam(node.moduleReference.expression)
    )
      unsupported.push("admission import-equals");
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      aliases.has(node.initializer.text)
    )
      unsupported.push("admission alias assigned to another binding");
    if (
      ts.isCallExpression(node) &&
      node.arguments.some(
        (arg) => ts.isIdentifier(arg) && aliases.has(arg.text),
      )
    )
      unsupported.push("admission alias passed as callable value");
    if (
      (ts.isPropertyAccessExpression(node) && aliases.has(node.name.text)) ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        aliases.has(node.argumentExpression.text))
    )
      unsupported.push("indirect admission alias access");
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { bindings, calls, unsupported };
}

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
      const name = relative(webRoot, path).replaceAll("\\", "/");
      if (name === seam || !content.includes("workflow/api")) continue;
      const observed = inspect(path, content);
      if (!observed) continue;
      actual[name] = [observed.imports, observed.starts];
      unexpected.push(
        ...observed.unsupported.map((reason) => `${name}: ${reason}`),
      );
    }
    expect(unexpected).toEqual([]);
    expect(actual).toEqual(inventory);
    expect(
      Object.values(actual).reduce((sum, [, starts]) => sum + starts.length, 0),
    ).toBe(0);
  });

  test("the standalone native Node release fixture is isolated from production inventory", () => {
    // The fixture intentionally invokes the real SDK against disposable PG;
    // keep it in the already excluded test-only directory, not an exception
    // to the production launch inventory.
    const fixtureName = "workflow-postgres-release-identity.node-fixture.ts";
    const fixture = join(webRoot, "lib", "__fixtures__", fixtureName);
    expect(inspect(fixture, readFileSync(fixture, "utf8"))?.imports).toBe(1);
    expect(
      inspect(fixture, readFileSync(fixture, "utf8"))?.unsupported,
    ).toContain("unclassified start target");
    const production = [...productionFiles(webRoot)];
    expect(production).not.toContain(fixture);
    expect(
      production
        .filter((path) => readFileSync(path, "utf8").includes(fixtureName))
        .map((path) => relative(webRoot, path)),
    ).toEqual([]);
  });

  test("the compatibility seam consists only of exact SDK re-exports", () => {
    const source = ts.createSourceFile(
      seam,
      readFileSync(join(webRoot, seam), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    expect(source.statements).toHaveLength(1);
    const [statement] = source.statements;
    if (
      !statement ||
      !ts.isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      !isWorkflowApi(statement.moduleSpecifier) ||
      !statement.exportClause ||
      !ts.isNamedExports(statement.exportClause)
    )
      throw new Error("invalid admission seam");
    expect(
      statement.exportClause.elements
        .map((element) => {
          expect(element.propertyName?.text).toBe("start");
          expect(element.isTypeOnly).toBe(false);
          return element.name.text;
        })
        .sort(),
    ).toEqual([...aliases].sort());
  });

  test("all aliases preserve exact SDK function identity in a fresh process", () => {
    // Other tests mock workflow/api globally; a fresh process proves the
    // actual pinned package exports, without launching any Workflow.
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `const sdk=await import("workflow/api");
        const exports=await import("./lib/release-admission/start.ts");
        if (Object.keys(exports).length!==15 || Object.values(exports).some(value=>value!==sdk.start)) throw Error("admission alias identity mismatch");`,
      ],
      cwd: webRoot,
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "test" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
  });

  test("every named SDK launch remains classified and directly bound", () => {
    const actual: Record<string, [string, string][]> = {};
    const unexpected: string[] = [];
    for (const path of productionFiles(webRoot)) {
      const name = relative(webRoot, path).replaceAll("\\", "/");
      if (name === seam) continue;
      const content = readFileSync(path, "utf8");
      if (
        !content.includes(seamModule) &&
        ![...aliases].some((alias) => content.includes(alias))
      )
        continue;
      const observed = inspectAlias(name, content);
      if (observed.calls.length || observed.bindings.length)
        actual[name] = observed.calls;
      unexpected.push(
        ...observed.unsupported.map((reason) => `${name}: ${reason}`),
      );
      expect([...observed.bindings].sort()).toEqual(
        observed.calls.map(([alias]) => alias).sort(),
      );
    }
    expect(unexpected).toEqual([]);
    expect(actual).toEqual(classified);
    expect(Object.values(actual).flat()).toHaveLength(15);
  });

  test("recognizes exact admission alias binding and rejects renamed or unclassified targets", () => {
    expect(
      inspectAlias(
        "fixture.ts",
        `const [{startChatIngress}] = await Promise.all([import("${seamModule}")]); startChatIngress(runAgentWorkflow,[])`,
      ),
    ).toEqual({
      bindings: ["startChatIngress"],
      calls: [["startChatIngress", "runAgentWorkflow"]],
      unsupported: [],
    });
    expect(
      inspectAlias(
        "fixture.ts",
        `const {startChatIngress} = await import("${seamModule}"); startChatIngress(runAgentWorkflow,[])`,
      ),
    ).toEqual({
      bindings: ["startChatIngress"],
      calls: [["startChatIngress", "runAgentWorkflow"]],
      unsupported: [],
    });
    expect(
      inspectAlias(
        "fixture.ts",
        `import {startChatIngress as launch} from "${seamModule}"; launch(runAgentWorkflow,[])`,
      ).unsupported,
    ).toContain("unsupported admission alias binding");
    expect(
      inspectAlias(
        "fixture.ts",
        `import {startChatIngress} from "${seamModule}"; startChatIngress(resolveWorkflow(),[])`,
      ).unsupported,
    ).toContain("unclassified admission alias target");
  });

  test.each([
    [
      `import api = require("${seamModule}"); api.startChatIngress(runAgentWorkflow, []);`,
      "admission import-equals",
    ],
    [
      `const launch = startChatIngress; launch(runAgentWorkflow, []);`,
      "admission alias assigned to another binding",
    ],
    [`register(startChatIngress);`, "admission alias passed as callable value"],
    [
      `api.startChatIngress(runAgentWorkflow, []);`,
      "indirect admission alias access",
    ],
    [
      `api["startChatIngress"](runAgentWorkflow, []);`,
      "indirect admission alias access",
    ],
  ])("flags indirect admission alias forms: %s", (source, issue) => {
    expect(inspectAlias("fixture.ts", source).unsupported).toContain(issue);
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
