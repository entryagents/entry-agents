import { assertConfirmedGlobalSkillRefs } from "@/lib/skills/global-skill-refs";

export function readInstalledSkills(
  value: unknown,
  state: {
    loading: boolean;
    hasError: boolean;
    writeUncertain: boolean;
  },
) {
  if (state.loading || state.hasError || state.writeUncertain) return null;
  try {
    return assertConfirmedGlobalSkillRefs(value);
  } catch {
    return null;
  }
}
