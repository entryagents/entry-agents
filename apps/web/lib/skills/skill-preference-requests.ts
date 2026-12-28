import { fetcherNoStore } from "@/lib/swr";
import {
  assertConfirmedGlobalSkillRefs,
  type GlobalSkillRef,
} from "./global-skill-refs";

export async function fetchConfirmedSkillPreferences<
  T extends { preferences: { globalSkillRefs: GlobalSkillRef[] } },
>(expected?: GlobalSkillRef[]): Promise<T> {
  const response = await fetcherNoStore<T>("/api/settings/preferences");
  assertConfirmedGlobalSkillRefs(
    response?.preferences?.globalSkillRefs,
    expected,
  );
  return response;
}
