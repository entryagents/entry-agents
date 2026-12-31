import * as path from "path";
import type { Sandbox } from "@entry-agents/sandbox";
import { parseSkillFrontmatter } from "../discovery";
import { frontmatterToOptions } from "../types";
import { BUILTIN_SKILLS } from "./generated";

export { BUILTIN_SKILLS };

/**
 * Ensure the curated set of built-in, generically-useful skills (browser
 * automation, no-API-key web search, ...) exist in a sandbox's global skills
 * directory, so discoverSkills() picks them up for every session regardless
 * of what project the user is working on.
 *
 * Text-only/existing skills skip already-present manifests. Video needs
 * its physical supplemental files and repairs an interrupted current bundle.
 */
export async function seedBuiltinSkills(
  sandbox: Sandbox,
  globalSkillsDirectory: string,
): Promise<void> {
  await Promise.all(
    BUILTIN_SKILLS.map(async (skill) => {
      const skillDir = path.posix.join(globalSkillsDirectory, skill.name);
      if (skill.name === "video") {
        await ensureBuiltinVideoBundle(sandbox, skillDir);
        return;
      }
      const skillMdPath = path.posix.join(skillDir, "SKILL.md");

      try {
        await sandbox.access(skillMdPath);
        return;
      } catch {
        // Not present yet, fall through to write it.
      }

      await Promise.all(
        Object.entries(skill.files).map(([relativePath, content]) =>
          sandbox.writeFile(
            path.posix.join(skillDir, relativePath),
            content,
            "utf-8",
          ),
        ),
      );
    }),
  );
}

async function hasFile(sandbox: Sandbox, filePath: string): Promise<boolean> {
  try {
    await sandbox.access(filePath);
    return true;
  } catch (error) {
    // Access failures are not always absence (e.g. transport or permission).
    // These exact signals are the LocalSandbox and BoxdSandbox missing-file
    // contracts. Never turn an ambiguous read into a potentially overwriting
    // write.
    if (
      (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ||
      (error instanceof Error &&
        error.message === `Path does not exist: ${filePath}`)
    )
      return false;
    throw error;
  }
}

/** Only repair the shipped video bundle, never a custom manifest or existing
 * supplemental file. Publish the manifest last on first materialization so
 * discovery cannot mistake an interrupted write for an installed bundle. */
export async function ensureBuiltinVideoBundle(
  sandbox: Sandbox,
  directory: string,
): Promise<string> {
  const skill = BUILTIN_SKILLS.find((item) => item.name === "video");
  const manifest = skill?.files["SKILL.md"];
  if (!skill || !manifest) throw new Error("Video skill is not bundled");
  const manifestPath = path.posix.join(directory, "SKILL.md");
  const hasManifest = await hasFile(sandbox, manifestPath);
  if (hasManifest) {
    const existing = await sandbox.readFile(manifestPath, "utf-8");
    if (existing !== manifest) return existing;
  }

  // Await all writes before publishing the manifest; preserve already present
  // files, including user edits. A later invocation retries only missing files.
  const files = Object.entries(skill.files).filter(
    ([name]) => name !== "SKILL.md",
  );
  const missing = (
    await Promise.all(
      files.map(async ([name, content]) => {
        const target = path.posix.join(directory, name);
        return (await hasFile(sandbox, target)) ? null : { target, content };
      }),
    )
  ).filter((entry) => entry !== null);
  const parents = new Set(
    missing.map((entry) => path.posix.dirname(entry.target)),
  );
  // Some remote filesystem adapters do not create upload parents.
  for (const parent of parents)
    await sandbox.mkdir(parent, { recursive: true });
  const writes = await Promise.allSettled(
    missing.map(async ({ target, content }) => {
      if (!(await hasFile(sandbox, target))) {
        await sandbox.writeFile(target, content, "utf-8");
      }
    }),
  );
  if (writes.some((write) => write.status === "rejected")) {
    throw new Error("Video skill bundle could not be fully installed");
  }
  if (!hasManifest && !(await hasFile(sandbox, manifestPath))) {
    await sandbox.writeFile(manifestPath, manifest, "utf-8");
  }
  return await sandbox.readFile(manifestPath, "utf-8");
}

/**
 * Returns static SkillMetadata for all builtin skills (e.g. agent-browser, sandbox)
 * without requiring any network calls or sandbox filesystem operations.
 */
export function getBuiltinSkillsMetadata() {
  return BUILTIN_SKILLS.map((skill) => {
    const content = skill.files["SKILL.md"] ?? "";
    const parsed = parseSkillFrontmatter(content);
    return {
      source: "builtin" as const,
      name: skill.name,
      description: parsed.success ? parsed.data.description : skill.name,
      path: path.posix.join("/root/.agents/skills", skill.name),
      filename: "SKILL.md",
      options: parsed.success ? frontmatterToOptions(parsed.data) : {},
    };
  });
}
