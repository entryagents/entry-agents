import { globalSkillRefsSchema } from "@/lib/skills/global-skill-refs";

export function readInstalledSkills(
  value: unknown,
  state: {
    loading: boolean;
    error: unknown;
    writeUncertain: boolean;
  },
) {
  if (state.loading || state.error || state.writeUncertain) return null;
  const parsed = globalSkillRefsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
