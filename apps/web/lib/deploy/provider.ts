/**
 * Pluggable Deployment Provider Registry — mirrors `packages/sandbox` so
 * Entry can support up to 8+ deployment providers (Vercel today, PXXL,
 * Cloudflare Pages, Netlify, Railway, Fly.io, Render, AWS Amplify next)
 * through capabilities and shared deployment state contracts without
 * branching UI logic on provider names.
 */

export type DeployProviderId =
  | "vercel"
  | "pxxl"
  | "cloudflare"
  | "netlify"
  | "railway"
  | "fly"
  | "render"
  | "aws-amplify";

export type DeployEnvironment = "production" | "preview";

export type DeployVisibility = "public" | "private";

export type DeployVerifiedStatus = "building" | "live" | "failed" | "private";

export interface DeployProviderCapabilities {
  supportsPreviewDeploys: boolean;
  supportsVisibilityToggle: boolean;
  supportsProtectionBypass: boolean;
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
      supportsVisibilityToggle: true,
      supportsProtectionBypass: true,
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
      supportsVisibilityToggle: false,
      supportsProtectionBypass: false,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: false,
    },
  },
  cloudflare: {
    id: "cloudflare",
    label: "Cloudflare Pages",
    regionLabel: "Global edge",
    domainSuffix: ".pages.dev",
    available: false,
    capabilities: {
      supportsPreviewDeploys: true,
      supportsVisibilityToggle: true,
      supportsProtectionBypass: false,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: true,
    },
  },
  netlify: {
    id: "netlify",
    label: "Netlify",
    regionLabel: "Global edge",
    domainSuffix: ".netlify.app",
    available: false,
    capabilities: {
      supportsPreviewDeploys: true,
      supportsVisibilityToggle: true,
      supportsProtectionBypass: false,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: true,
    },
  },
  railway: {
    id: "railway",
    label: "Railway",
    regionLabel: "US / EU / Asia",
    domainSuffix: ".up.railway.app",
    available: false,
    capabilities: {
      supportsPreviewDeploys: true,
      supportsVisibilityToggle: false,
      supportsProtectionBypass: false,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: true,
    },
  },
  fly: {
    id: "fly",
    label: "Fly.io",
    regionLabel: "Global microVMs",
    domainSuffix: ".fly.dev",
    available: false,
    capabilities: {
      supportsPreviewDeploys: false,
      supportsVisibilityToggle: false,
      supportsProtectionBypass: false,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: false,
    },
  },
  render: {
    id: "render",
    label: "Render",
    regionLabel: "US / EU / Singapore",
    domainSuffix: ".onrender.com",
    available: false,
    capabilities: {
      supportsPreviewDeploys: true,
      supportsVisibilityToggle: false,
      supportsProtectionBypass: false,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: true,
    },
  },
  "aws-amplify": {
    id: "aws-amplify",
    label: "AWS Amplify",
    regionLabel: "AWS global",
    domainSuffix: ".amplifyapp.com",
    available: false,
    capabilities: {
      supportsPreviewDeploys: true,
      supportsVisibilityToggle: true,
      supportsProtectionBypass: false,
      supportsBuildLogs: true,
      supportsCustomDomains: true,
      supportsInstantSubdomain: true,
      requiresOAuth: false,
    },
  },
};

export function getDeployProvider(id: DeployProviderId): DeployProviderMeta {
  return DEPLOY_PROVIDERS[id];
}

export function listDeployProviders(): DeployProviderMeta[] {
  return Object.values(DEPLOY_PROVIDERS);
}

export function listAvailableDeployProviders(): DeployProviderMeta[] {
  return Object.values(DEPLOY_PROVIDERS).filter((p) => p.available);
}
