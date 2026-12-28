"use client";

import useSWR from "swr";
import { fetcher } from "@/lib/swr";
import { fetchConfirmedSkillPreferences } from "@/lib/skills/skill-preference-requests";
import type { SandboxType } from "@/components/sandbox-selector-compact";
import type { EmailPreferences } from "@/lib/email/preferences";
import {
  assertConfirmedGlobalSkillRefs,
  type GlobalSkillRef,
} from "@/lib/skills/global-skill-refs";

export type DiffMode = "unified" | "split";

export interface UserPreferences {
  defaultModelId: string | null;
  defaultSubagentModelId: string | null;
  defaultSandboxType: SandboxType;
  defaultDiffMode: DiffMode;
  autoCommitPush: boolean;
  autoCreatePr: boolean;
  compactionThreshold: number;
  defaultPermissionMode: "ask" | "autoAccept" | "fullAccess";
  alertsEnabled: boolean;
  alertSoundEnabled: boolean;
  publicUsageEnabled: boolean;
  guidedFrontendWorkflowEnabled: boolean;
  globalSkillRefs: GlobalSkillRef[];
  enabledModelIds: string[];
  emailPreferences: EmailPreferences;
}

interface PreferencesResponse {
  preferences: UserPreferences;
}

export function useUserPreferences() {
  const { data, error, isLoading, mutate } = useSWR<PreferencesResponse>(
    "/api/settings/preferences",
    fetcher,
  );

  const preferences = data?.preferences;

  const updatePreferences = async (
    updates: Partial<UserPreferences>,
  ): Promise<UserPreferences> => {
    const res = await fetch("/api/settings/preferences", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updates),
    });

    if (!res.ok) {
      const errorData = (await res.json()) as { error?: string };
      throw new Error(errorData.error ?? "Failed to update preferences");
    }

    const responseData = (await res.json()) as PreferencesResponse;
    if (updates.globalSkillRefs !== undefined) {
      assertConfirmedGlobalSkillRefs(
        responseData?.preferences?.globalSkillRefs,
        updates.globalSkillRefs,
      );
    }
    // Only cache an acknowledged, and for a skill edit confirmed, response.
    await mutate(
      { preferences: responseData.preferences },
      { revalidate: false },
    );
    return responseData.preferences;
  };

  // An explicit fresh GET, not a bound SWR mutate's possibly stale return.
  const refreshInstalledSkills = async (expected?: GlobalSkillRef[]) => {
    const response =
      await fetchConfirmedSkillPreferences<PreferencesResponse>(expected);
    await mutate(response, { revalidate: false });
    return response;
  };

  return {
    preferences,
    loading: isLoading,
    error: error ? error.message || "Preferences are unavailable" : null,
    hasError: Boolean(error),
    updatePreferences,
    refreshPreferences: mutate,
    refreshInstalledSkills,
  };
}
