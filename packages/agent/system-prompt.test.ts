import { describe, expect, test } from "bun:test";
import { buildSystemPrompt, buildSystemPromptParts } from "./system-prompt";
import { BUILTIN_SKILLS } from "./skills/builtin/generated";
import { buildUnattendedSystemPrompt } from "./unattended-prompt";

function commonPrefixLength(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

describe("buildSystemPrompt guided frontend workflow", () => {
  test("omits the guided frontend workflow section by default", () => {
    const prompt = buildSystemPrompt({});
    expect(prompt).not.toContain("Guided Frontend Workflow");
    expect(prompt).not.toContain("design.md");
  });

  test("omits the section when explicitly false", () => {
    const prompt = buildSystemPrompt({ guidedFrontendWorkflow: false });
    expect(prompt).not.toContain("Guided Frontend Workflow");
  });

  test("injects the guided frontend workflow section when enabled", () => {
    const prompt = buildSystemPrompt({ guidedFrontendWorkflow: true });
    expect(prompt).toContain("Guided Frontend Workflow");
    expect(prompt).toContain("design.md");
  });

  test("guided frontend workflow section is appended after other sections", () => {
    const withSkills = buildSystemPrompt({
      guidedFrontendWorkflow: true,
      customInstructions: "Always use pnpm.",
      cwd: ".",
    });
    const customIdx = withSkills.indexOf("Always use pnpm.");
    const guidedIdx = withSkills.indexOf("Guided Frontend Workflow");
    expect(customIdx).toBeGreaterThan(-1);
    expect(guidedIdx).toBeGreaterThan(customIdx);
  });
});

describe("buildSystemPromptParts prefix caching stability", () => {
  const baseOptions = {
    modelId: "deepseek/deepseek-chat",
    cwd: "/workspace/repo",
    customInstructions: "Always run pnpm run ci before merging.",
    skills: [
      {
        name: "unslop",
        description: "Polish UI to remove generic AI aesthetics.",
        path: "/skills/unslop",
        filename: "SKILL.md",
        options: {},
      },
    ],
    secretCatalog: [{ name: "DEEPGRAM_API_KEY", description: "Speech API" }],
    mcpSummary: {
      bridged: true,
      servers: [{ name: "executor", toolCount: 12 }],
      directToolNames: [],
      connectedIntegrations: ["github"],
    },
  };

  test("orders dynamicParts from most-stable to least-stable", () => {
    const { dynamicContext } = buildSystemPromptParts({
      ...baseOptions,
      currentBranch: "feat/session-1",
      environmentDetails: "Node 24 / Bun 1.3",
      guidedFrontendWorkflow: true,
    });

    const dateIdx = dynamicContext.indexOf("Current date:");
    const skillsIdx = dynamicContext.indexOf("## Skills");
    const cwdIdx = dynamicContext.indexOf("Working directory:");
    const customIdx = dynamicContext.indexOf("# Project-Specific Instructions");
    const secretsIdx = dynamicContext.indexOf(
      "## Available User Secrets & API Keys",
    );
    const mcpIdx = dynamicContext.indexOf("## Connected MCP Servers");
    const branchIdx = dynamicContext.indexOf("Current branch:");
    const sandboxIdx = dynamicContext.indexOf("# Cloud Sandbox");
    const envDetailsIdx = dynamicContext.indexOf("Node 24 / Bun 1.3");
    const guidedIdx = dynamicContext.indexOf("# Guided Frontend Workflow");

    expect(dateIdx).toBeGreaterThan(-1);
    expect(skillsIdx).toBeGreaterThan(dateIdx);
    expect(cwdIdx).toBeGreaterThan(skillsIdx);
    expect(customIdx).toBeGreaterThan(cwdIdx);
    expect(secretsIdx).toBeGreaterThan(customIdx);
    expect(mcpIdx).toBeGreaterThan(secretsIdx);
    expect(branchIdx).toBeGreaterThan(mcpIdx);
    expect(sandboxIdx).toBeGreaterThan(branchIdx);
    expect(envDetailsIdx).toBeGreaterThan(sandboxIdx);
    expect(guidedIdx).toBeGreaterThan(envDetailsIdx);
  });

  test("preserves shared prefix across different sessions and branches", () => {
    const sessionA = buildSystemPrompt({
      ...baseOptions,
      currentBranch: "feat/session-a",
      environmentDetails: "Session A sandbox",
    });
    const sessionB = buildSystemPrompt({
      ...baseOptions,
      currentBranch: "feat/session-b",
      environmentDetails: "Session B sandbox",
    });

    const sharedLen = commonPrefixLength(sessionA, sessionB);
    const branchStart = sessionA.indexOf("Current branch: feat/session-a");

    // Everything up to the branch name must be byte-for-byte identical
    expect(sharedLen).toBeGreaterThanOrEqual(branchStart);
    expect(sessionA.slice(0, sharedLen)).toContain("## Skills");
    expect(sessionA.slice(0, sharedLen)).toContain(
      "Always run pnpm run ci before merging.",
    );
    expect(sessionA.slice(0, sharedLen)).toContain("DEEPGRAM_API_KEY");
    expect(sessionA.slice(0, sharedLen)).toContain("## Connected MCP Servers");
  });
});

describe("workspace-neutral interactive prompt", () => {
  test("ordinary chat does not imply an existing workspace or repository", () => {
    const prompt = buildSystemPrompt({});
    expect(prompt).not.toContain("running inside the Entry workspace");
    expect(prompt).not.toContain("Working directory:");
    expect(prompt).not.toContain("Current branch:");
    expect(prompt).toContain(
      "questions, explanations, ideas, drafts and reviews of supplied content directly",
    );
    expect(prompt).toContain(
      "Even a question about code or pasted code does not imply an existing repository",
    );
    expect(prompt).toContain(
      "not workspace tools (including status or provisioning)",
    );
    expect(prompt).toContain(
      "Use sandbox-free tools or delegation when relevant",
    );
    expect(prompt).toContain(
      "Never invent files, repositories, branches, or workspace readiness.",
    );
    expect(prompt).toContain(
      "No ready workspace context was supplied for this step.",
    );
    expect(prompt).toContain(
      "No authenticated GitHub context is supplied for this step.",
    );
  });

  test("actual workspace work remains available without a linked repository", () => {
    const prompt = buildSystemPrompt({ cwd: "/fixture/local" });
    expect(prompt).toContain("Working directory: `/fixture/local`");
    expect(prompt).toContain("A working directory is recorded for this step.");
    expect(prompt).toContain(
      "No authenticated GitHub context is supplied for this step.",
    );
    expect(prompt).toContain(
      "For explicit file creation, project edits, builds/tests or real OS execution, use the appropriate tool directly",
    );
    expect(prompt).toContain(
      "workspace tools can provision or restore on demand",
    );
    expect(prompt).toContain(
      "If work on an existing project is requested but no target is identified, ask which project.",
    );
    expect(prompt).toContain("Always `read` a file before `edit`");
  });

  test("1024 deterministic context combinations preserve factual labels and guardrails", () => {
    const githubVariants = [
      {
        input: undefined,
        expected: "No authenticated GitHub context is supplied",
      },
      {
        input: { hasRepo: false },
        expected: "no repository is linked in this context",
      },
      {
        input: { hasRepo: true, repoOwner: "fixture", repoName: "public" },
        expected:
          "Linked GitHub repository: fixture/public. A link does not prove it has been checked out.",
      },
      {
        input: { hasRepo: true, repoOwner: "fixture" },
        expected:
          "A GitHub repository link is indicated, but its identity is unavailable",
      },
    ];
    const workspaces = [
      {},
      { cwd: "/fixture/standalone" },
      { cwd: "/fixture/repository", currentBranch: "main" },
      { cwd: "/fixture/local", environmentDetails: "Fixture environment" },
    ];
    let scenarios = 0;
    for (const modelId of [
      "claude-fixture",
      "gpt-fixture",
      "gemini-fixture",
      "other-fixture",
    ])
      for (const workspace of workspaces)
        for (const github of githubVariants)
          for (const planMode of [false, true])
            for (const guidedFrontendWorkflow of [false, true])
              for (const sandboxFreeOnly of [false, true])
                for (const customInstructions of [
                  undefined,
                  "Use project style.",
                ]) {
                  const result = buildSystemPromptParts({
                    ...workspace,
                    github: github.input,
                    modelId,
                    planMode,
                    guidedFrontendWorkflow,
                    sandboxFreeOnly,
                    customInstructions,
                  });
                  expect(result.staticCore).toBe(
                    buildSystemPromptParts({ modelId }).staticCore,
                  );
                  expect(result.dynamicContext).toContain(github.expected);
                  expect(result.dynamicContext).toContain(
                    sandboxFreeOnly
                      ? "Workspace commands and provisioning are disabled for this run"
                      : workspace.cwd
                        ? "A working directory is recorded for this step"
                        : "No ready workspace context was supplied for this step",
                  );
                  expect(
                    result.dynamicContext.includes("Working directory:"),
                  ).toBe(Boolean(workspace.cwd));
                  expect(
                    result.dynamicContext.includes("Current branch:"),
                  ).toBe(Boolean(workspace.currentBranch));
                  expect(
                    result.dynamicContext.includes("## Plan Mode (Read-Only)"),
                  ).toBe(planMode);
                  expect(
                    result.dynamicContext.includes(
                      "# Guided Frontend Workflow (active for this turn)",
                    ),
                  ).toBe(guidedFrontendWorkflow);
                  scenarios++;
                }
    expect(scenarios).toBe(1024);
  });

  test("managed PR review, mentions and automations keep their dedicated prompts exactly", () => {
    for (const mode of [
      "pr_review",
      "github_mention",
      "review_followup",
      "automation_sandbox",
      "automation_sandbox_free",
    ] as const) {
      const result = buildSystemPromptParts({
        unattendedPromptMode: mode,
        cwd: "/fixture",
        currentBranch: "fixture",
        github: { hasRepo: true, repoOwner: "fixture", repoName: "private" },
        guidedFrontendWorkflow: true,
        planMode: true,
      });
      expect(result.staticCore).toBe(buildUnattendedSystemPrompt(mode));
      expect(result.dynamicContext).toMatch(
        /^Current UTC date: \d{4}-\d{2}-\d{2}$/,
      );
    }
  });

  test("sandbox skill agrees with demand-based provisioning and generated bundle is exact", async () => {
    const source = await Bun.file(
      new URL("skills/builtin/sandbox/SKILL.md", import.meta.url),
    ).text();
    expect(
      BUILTIN_SKILLS.find((skill) => skill.name === "sandbox")?.files[
        "SKILL.md"
      ],
    ).toBe(source);
    expect(source).toContain("Absence is not a provisioning failure.");
    expect(source).toContain("not ordinary chat questions");
    expect(source).not.toContain(
      "Provisioning keeps running in the background",
    );
  });
});

test("the embedded deep-research skill exactly matches its no-workspace public-research source", async () => {
  const source = await Bun.file(
    new URL("skills/builtin/deep-research/SKILL.md", import.meta.url),
  ).text();
  expect(
    BUILTIN_SKILLS.find((skill) => skill.name === "deep-research")?.files[
      "SKILL.md"
    ],
  ).toBe(source);
  expect(source).toContain("without inspecting workspace files");
  expect(source).toContain("sandboxFree: true");
});
