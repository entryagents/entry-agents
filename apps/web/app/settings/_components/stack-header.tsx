"use client";

import useSWR from "swr";
import { useMcpServers } from "@/hooks/use-mcp-servers";
import { useUserSecrets } from "@/hooks/use-user-secrets";
import type { IntegrationToolkitsResult } from "@/lib/integrations/registry-types";
import { fetcher } from "@/lib/swr";
import { SettingsSectionHeader } from "./settings-section-header";

export function StackHeader({
  title,
  description,
}: {
  readonly title: string;
  readonly description: string;
}) {
  const {
    servers,
    loading: serversLoading,
    error: serversError,
  } = useMcpServers();
  const {
    secrets,
    loading: secretsLoading,
    error: secretsError,
  } = useUserSecrets();
  const {
    data: toolkitsData,
    error: toolkitsError,
    isLoading: toolkitsLoading,
  } = useSWR<IntegrationToolkitsResult>("/api/integrations", fetcher);
  // The catalog can be paginated; never infer a total from its current page.
  const connected = toolkitsData?.connectedCount;
  const linkedCount =
    !toolkitsLoading &&
    !toolkitsError &&
    !toolkitsData?.error &&
    toolkitsData?.configured &&
    typeof connected === "number" &&
    Number.isSafeInteger(connected) &&
    connected >= 0
      ? `${connected} linked`
      : null;
  const mcpCount =
    !serversLoading && !serversError
      ? `${servers.filter((s) => s.enabled).length}/${servers.length}`
      : null;
  const secretCount =
    !secretsLoading && !secretsError ? String(secrets.length) : null;

  return (
    <SettingsSectionHeader
      title={title}
      description={description}
      navigationLabel="Stack and tools navigation"
      tabs={[
        {
          href: "/settings/connections",
          label: "Connected apps",
          count: linkedCount,
        },
        { href: "/settings/mcp-servers", label: "MCP tools", count: mcpCount },
        { href: "/settings/secrets", label: "API keys", count: secretCount },
      ]}
    />
  );
}
