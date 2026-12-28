import type { NextConfig } from "next";

const SHA_PATTERN = /^[0-9a-f]{40}$/;

// This is an operator-supplied immutable source identity, not request input.
// Without the explicit release marker, leave ordinary Next builds untouched.
export function releaseBuildIdentity(
  env: Pick<
    NodeJS.ProcessEnv,
    "ENTRY_SELF_HOST_RELEASE_SHA" | "NEXT_DEPLOYMENT_ID" | "VERCEL"
  >,
): Pick<NextConfig, "deploymentId" | "generateBuildId"> {
  const sha = env.ENTRY_SELF_HOST_RELEASE_SHA;
  if (sha === undefined) {
    // Next's platform-provided deployment identity is outside our contract.
    // On self-hosting, a deployment ID without an immutable source ID would
    // trigger Next 16's shared, constant BUILD_ID across releases.
    if (env.NEXT_DEPLOYMENT_ID && env.VERCEL !== "1") {
      throw new Error(
        "Self-host NEXT_DEPLOYMENT_ID requires ENTRY_SELF_HOST_RELEASE_SHA",
      );
    }
    return {};
  }
  if (!SHA_PATTERN.test(sha) || sha === "0".repeat(40)) {
    throw new Error("Invalid ENTRY_SELF_HOST_RELEASE_SHA");
  }
  const id = `entry-${sha}`;
  if (env.NEXT_DEPLOYMENT_ID !== undefined && env.NEXT_DEPLOYMENT_ID !== id) {
    throw new Error("Self-host release deployment identity mismatch");
  }
  // Keep old static manifests addressable by a unique, immutable build ID
  // while enabling Next's navigation skew protection on the same identity.
  return { deploymentId: id, generateBuildId: () => id };
}
