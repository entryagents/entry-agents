/**
 * Pluggable Deployment Provider Registry — mirrors `packages/sandbox` so
 * Entry can support multiple deployment targets (Vercel today, PXXL Nigeria
 * deployment platform and others next) via capabilities without provider
 * branching in the UI or agent.
 */

export type DeployProviderId = "vercel" | "pxxl";

export interface DeployProviderCapabilities {
  supportsPreviewDeploys: boolean;
  supportsBuildLogs: boolean;
  supportsCustomDomains: boolean;
  supportsInstantSubdomain: boolean;
  requiresOAuth: boolean;
}

export interface DeployProviderMeta {
  id: DeployProviderId;
  label: string;
  regionLabel: string;
  domainSuffix: string;
  available: boolean;
  capabilities: DeployProviderCapabilities;
}

export const DEPLOY_PROVIDERS: Record<DeployProviderId, DeployProviderMeta> = {
  vercel: {
    id: "vercel",
    label: "Vercel",
    regionLabel: "Global edge",
    domainSuffix: ".vercel.app",
    available: true,
    capabilities: {
      supportsPreviewDeploys: true,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: true,
    },
  },
  pxxl: {
    id: "pxxl",
    label: "PXXL",
    regionLabel: "Nigeria / Africa",
    domainSuffix: ".pxxl.space",
    available: false,
    capabilities: {
      supportsPreviewDeploys: true,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: false,
    },
  },
};

export function listDeployProviders(): DeployProviderMeta[] {
  return Object.values(DEPLOY_PROVIDERS);
}
