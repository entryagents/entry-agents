import { describe, expect, test } from "bun:test";
import { buildSystemPrompt } from "./system-prompt";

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

  test("orders dynamicContext from most-stable to least-stable so Current branch does not bust prefix cache", () => {
    const shared = {
      modelId: "deepseek-v4.1-flash",
      cwd: "/workspace/repo",
      customInstructions: "Follow AGENTS.md.",
      skills: [
        {
          name: "unslop",
          description: "UI polish",
          path: ".agents/skills/unslop/SKILL.md",
          filename: "SKILL.md",
          options: {},
        },
      ],
    };
    const sessionA = buildSystemPrompt({
      ...shared,
      currentBranch: "feat/alpha",
    });
    const sessionB = buildSystemPrompt({
      ...shared,
      currentBranch: "fix/beta",
    });

    const branchAIdx = sessionA.indexOf("Current branch: feat/alpha");
    const skillsIdx = sessionA.indexOf("unslop");
    const customIdx = sessionA.indexOf("Follow AGENTS.md.");

    expect(skillsIdx).toBeGreaterThan(-1);
    expect(customIdx).toBeGreaterThan(skillsIdx);
    expect(branchAIdx).toBeGreaterThan(customIdx);

    // Everything before `Current branch:` is 100% identical across sessions
    expect(sessionA.slice(0, branchAIdx)).toBe(sessionB.slice(0, branchAIdx));
  });
});
