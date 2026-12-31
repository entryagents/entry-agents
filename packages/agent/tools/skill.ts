import * as path from "path";
import { tool } from "ai";
import { z } from "zod";
import { getSandbox } from "./utils";
import {
  BUILTIN_SKILLS,
  ensureBuiltinVideoBundle,
  getBuiltinSkillsMetadata,
} from "../skills/builtin/seed";
import {
  extractSkillBody,
  substituteArguments,
  injectSkillDirectory,
} from "../skills/loader";
import { parseSkillFrontmatter } from "../skills/discovery";
import type { SkillMetadata } from "../skills/types";

/**
 * Extended agent context that includes skills.
 */
interface SkillAgentContext {
  skills?: SkillMetadata[];
}

/**
 * Get skills from experimental context.
 */
function getSkills(experimental_context: unknown): SkillMetadata[] {
  const context = experimental_context as SkillAgentContext | undefined;
  return context?.skills ?? getBuiltinSkillsMetadata();
}

const skillInputSchema = z.object({
  skill: z.string().describe("The skill name to invoke"),
  args: z.string().optional().describe("Optional arguments for the skill"),
  useBuiltin: z
    .boolean()
    .optional()
    .describe(
      "Choose the bundled built-in rather than a same-name workspace skill. For public research, choose the built-in deep-research skill.",
    ),
});

export const skillTool = tool({
  description: `Execute a skill within the main conversation.

When users ask you to perform tasks, check if any of the available skills can help complete the task more effectively. Skills provide specialized capabilities and domain knowledge.

When users ask you to run a "slash command" or reference "/<something>" (e.g., "/unslop", "/frontend-design", "/code-review", "/plan-mode"), they are referring to a skill. Use this tool to invoke the corresponding skill.

Example:
  User: "run /unslop on this page"
  Assistant: [Calls skill tool with skill: "unslop"]

How to invoke:
- Use this tool with the skill name and optional arguments
- Examples:
  - skill: "unslop" - invoke the unslop UI design & redline skill
  - skill: "frontend-design", args: "dashboard" - invoke with arguments

Important:
- When a skill is relevant, invoke this tool IMMEDIATELY as your first action
- When the user's message starts with "/<name>", they are invoking a skill — call this tool FIRST before any other tool
- NEVER just announce or mention a skill without actually calling this tool
- Only use skills listed in "Available skills" in your system prompt
- If you see a <command-name> tag in the conversation, the skill is ALREADY loaded - follow its instructions directly`,
  inputSchema: skillInputSchema,
  execute: async ({ skill, args, useBuiltin }, { experimental_context }) => {
    const skills = getSkills(experimental_context);

    // Find the skill by name (case-insensitive to match slash command behavior)
    const normalizedSkillName = skill.toLowerCase().replace(/^\//, "");
    const builtinSkill = getBuiltinSkillsMetadata().find(
      (s) => s.name.toLowerCase() === normalizedSkillName,
    );
    const foundSkill = useBuiltin
      ? builtinSkill
      : (skills.find((s) => s.name.toLowerCase() === normalizedSkillName) ??
        builtinSkill);
    if (!foundSkill) {
      const availableSkills = skills.map((s) => s.name).join(", ");
      return {
        success: false,
        error: `Skill '${skill}' not found. Available skills: ${availableSkills || "none"}`,
      };
    }

    // Check if skill disables model invocation
    if (foundSkill.options.disableModelInvocation) {
      return {
        success: false,
        error: `Skill '${skill}' cannot be invoked by the model (disable-model-invocation is set)`,
      };
    }

    // The curated research skill is self-contained text, not a workspace
    // dependency. Never demand a VM merely to read the bundled manifest.
    // A discovered custom skill still follows the existing workspace lookup.
    const bundledContent = BUILTIN_SKILLS.find(
      (b) => b.name.toLowerCase() === normalizedSkillName,
    )?.files["SKILL.md"];
    const embeddedResearch =
      normalizedSkillName === "deep-research" &&
      foundSkill.source === "builtin" &&
      foundSkill.path === builtinSkill?.path &&
      foundSkill.filename === builtinSkill.filename &&
      Boolean(bundledContent);
    let skillPath = foundSkill.path;
    const skillFilePath = path.join(skillPath, foundSkill.filename);
    let fileContent: string | undefined;
    try {
      if (embeddedResearch) {
        fileContent = bundledContent;
      } else {
        const sandbox = await getSandbox(experimental_context, "skill");
        if (normalizedSkillName === "video") {
          // The static fallback is metadata, not proof of a physical install.
          // Resolve HOME only for a built-in invocation; a discovered project
          // override retains its own manifest and directory.
          const builtin = getBuiltinSkillsMetadata().find(
            (item) => item.name === "video",
          );
          if (builtin && skillPath === builtin.path) {
            const home = await sandbox.exec(
              'printf %s "$HOME"',
              sandbox.workingDirectory,
              5_000,
            );
            const directory = home.success ? home.stdout.trim() : "";
            if (!path.posix.isAbsolute(directory) || directory.includes("\0")) {
              throw new Error("Workspace home unavailable");
            }
            skillPath = path.posix.join(
              directory,
              ".agents",
              "skills",
              "video",
            );
            fileContent = await ensureBuiltinVideoBundle(sandbox, skillPath);
          } else {
            fileContent = await sandbox.readFile(skillFilePath, "utf-8");
            // A discovered exact bundled manifest may have been partially seeded.
            const manifest = BUILTIN_SKILLS.find(
              (item) => item.name === "video",
            )?.files["SKILL.md"];
            if (fileContent === manifest) {
              fileContent = await ensureBuiltinVideoBundle(sandbox, skillPath);
            }
          }
        } else {
          fileContent = await sandbox.readFile(skillFilePath, "utf-8");
        }
      }
    } catch (err) {
      if (normalizedSkillName === "video") {
        return {
          success: false,
          error:
            "Video skill needs its complete files in a ready workspace. Retry after the workspace is ready.",
        };
      }
      if (bundledContent && normalizedSkillName !== "deep-research") {
        fileContent = bundledContent;
      } else {
        const message = err instanceof Error ? err.message : String(err);
        return {
          success: false,
          error: `Failed to read skill file: ${message}`,
        };
      }
    }

    if (fileContent === undefined) {
      return { success: false, error: "Skill content unavailable." };
    }

    if (
      normalizedSkillName === "video" ||
      (normalizedSkillName === "deep-research" && !embeddedResearch)
    ) {
      const current = parseSkillFrontmatter(fileContent);
      if (
        !current.success ||
        current.data.name.toLowerCase() !== normalizedSkillName ||
        current.data["disable-model-invocation"] === true
      ) {
        return {
          success: false,
          error:
            normalizedSkillName === "video"
              ? "Video skill's current manifest is invalid or disables model invocation."
              : "Research skill's current manifest is invalid or disables model invocation.",
        };
      }
    }

    // Parse and extract body (skip frontmatter)
    const body = extractSkillBody(fileContent);

    // Inject skill directory for script access
    const bodyWithDir = embeddedResearch
      ? body
      : injectSkillDirectory(body, skillPath);

    // Substitute arguments
    const content = substituteArguments(bodyWithDir, args);

    return {
      success: true,
      skillName: skill,
      ...(embeddedResearch ? {} : { skillPath }),
      content,
    };
  },
});

export type SkillToolInput = z.infer<typeof skillInputSchema>;
