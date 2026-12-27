"use client";

import useSWR from "swr";
import { useUserPlugins } from "@/hooks/use-user-plugins";
import { useUserPreferences } from "@/hooks/use-user-preferences";
import { fetcher } from "@/lib/swr";
import { SettingsSectionHeader } from "./settings-section-header";

interface SkillsCatalogResponse {
  builtinSkills?: Array<{ name: string }>;
}

export function ExtensionsHeader({
  title,
  description,
}: {
  readonly title: string;
  readonly description: string;
}) {
  // Same authoritative endpoint/cache key as the actual plugin directory.
  const {
    builtins,
    custom,
    loading: pluginsLoading,
    error: pluginsError,
  } = useUserPlugins();
  const {
    data: skillsData,
    error: skillsError,
    isLoading: skillsLoading,
  } = useSWR<SkillsCatalogResponse>("/api/skills/catalog", fetcher, {
    revalidateOnFocus: false,
  });
  const {
    preferences,
    loading: prefsLoading,
    error: prefsError,
  } = useUserPreferences();
  const allPlugins = [...builtins, ...custom];
  const pluginCount =
    !pluginsLoading && !pluginsError
      ? `${allPlugins.filter((p) => p.enabled).length}/${allPlugins.length}`
      : null;
  const skillCount =
    !skillsLoading &&
    !skillsError &&
    !prefsLoading &&
    !prefsError &&
    Array.isArray(skillsData?.builtinSkills) &&
    Array.isArray(preferences?.globalSkillRefs)
      ? String(
          skillsData.builtinSkills.length + preferences.globalSkillRefs.length,
        )
      : null;

  return (
    <SettingsSectionHeader
      title={title}
      description={description}
      navigationLabel="Extensions navigation"
      tabs={[
        { href: "/settings/plugins", label: "Plugins", count: pluginCount },
        { href: "/settings/skills", label: "Agent skills", count: skillCount },
      ]}
    />
  );
}
