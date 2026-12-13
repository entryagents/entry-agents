import { describe, expect, test } from "bun:test";
import {
  buildVercelSsoProtectionPayload,
  deriveVerifiedDeploymentStatus,
  isVercelLoginHtml,
  isVercelLoginRedirect,
  parseVercelVisibilityFromProject,
  resolveDeploymentPublicUrl,
  sanitizeVercelProjectName,
} from "./deploy-utils";

describe("buildVercelSsoProtectionPayload", () => {
  test("maps public visibility to ssoProtection: null", () => {
    expect(buildVercelSsoProtectionPayload("public")).toEqual({
      ssoProtection: null,
    });
  });

  test("maps private visibility to ssoProtection: { deploymentType: 'all' }", () => {
    expect(buildVercelSsoProtectionPayload("private")).toEqual({
      ssoProtection: { deploymentType: "all" },
    });
  });
});

describe("parseVercelVisibilityFromProject", () => {
  test("returns public when ssoProtection is null or absent", () => {
    expect(parseVercelVisibilityFromProject({ ssoProtection: null })).toBe(
      "public",
    );
    expect(parseVercelVisibilityFromProject({})).toBe("public");
    expect(parseVercelVisibilityFromProject(null)).toBe("public");
  });

  test("returns private when ssoProtection has a deploymentType", () => {
    expect(
      parseVercelVisibilityFromProject({
        ssoProtection: { deploymentType: "all" },
      }),
    ).toBe("private");
    expect(
      parseVercelVisibilityFromProject({
        ssoProtection: { deploymentType: "all_except_custom_domains" },
      }),
    ).toBe("private");
  });
});

describe("Vercel login wall detection", () => {
  test("detects vercel.com login and sso-api redirects", () => {
    expect(
      isVercelLoginRedirect(
        "https://vercel.com/sso-api?url=https%3A%2F%2Fmy-app.vercel.app&nonce=123",
      ),
    ).toBe(true);
    expect(isVercelLoginRedirect("https://vercel.com/login?next=/foo")).toBe(
      true,
    );
    expect(isVercelLoginRedirect("/_vercel/sso-api?url=/")).toBe(true);
    expect(isVercelLoginRedirect("https://my-app.vercel.app/dashboard")).toBe(
      false,
    );
  });

  test("detects Vercel Authentication HTML login pages", () => {
    expect(isVercelLoginHtml("<title>Login – Vercel</title>")).toBe(true);
    expect(
      isVercelLoginHtml("<h1>Authentication Required</h1><p>Vercel SSO</p>"),
    ).toBe(true);
    expect(isVercelLoginHtml("<title>My Cool App</title>")).toBe(false);
  });
});

describe("deriveVerifiedDeploymentStatus", () => {
  test("returns building for QUEUED, INITIALIZING, and BUILDING", () => {
    expect(deriveVerifiedDeploymentStatus({ readyState: "QUEUED" })).toBe(
      "building",
    );
    expect(deriveVerifiedDeploymentStatus({ readyState: "INITIALIZING" })).toBe(
      "building",
    );
    expect(deriveVerifiedDeploymentStatus({ readyState: "BUILDING" })).toBe(
      "building",
    );
  });

  test("returns failed for ERROR and CANCELED", () => {
    expect(deriveVerifiedDeploymentStatus({ readyState: "ERROR" })).toBe(
      "failed",
    );
    expect(deriveVerifiedDeploymentStatus({ readyState: "CANCELED" })).toBe(
      "failed",
    );
  });

  test("returns private when anonymous probe redirects to vercel.com login", () => {
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: {
          status: 302,
          location: "https://vercel.com/sso-api?url=https://demo.vercel.app",
        },
      }),
    ).toBe("private");
  });

  test("returns private when anonymous probe returns 401 or 403", () => {
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: { status: 401, location: null },
      }),
    ).toBe("private");
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: { status: 403, location: null },
      }),
    ).toBe("private");
  });

  test("returns private when 200 body is Vercel's login interstitial", () => {
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: {
          status: 200,
          location: null,
          bodySnippet:
            "<html><head><title>Login – Vercel</title></head></html>",
        },
      }),
    ).toBe("private");
  });

  test("returns live only when anonymous probe succeeds with real app content", () => {
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: {
          status: 200,
          location: null,
          bodySnippet: "<html><title>Entry Landing</title></html>",
        },
      }),
    ).toBe("live");
  });

  test("returns live on normal app redirect not pointing to Vercel auth", () => {
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: {
          status: 307,
          location: "/onboarding",
        },
      }),
    ).toBe("live");
  });

  test("never assumes live when READY deployment has not been probed yet", () => {
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: null,
        projectVisibility: "public",
      }),
    ).toBe("building");
    expect(
      deriveVerifiedDeploymentStatus({
        readyState: "READY",
        probe: null,
        projectVisibility: "private",
      }),
    ).toBe("private");
  });
});

describe("resolveDeploymentPublicUrl", () => {
  test("prefers custom domain then canonical public alias over private hash URL on production", () => {
    expect(
      resolveDeploymentPublicUrl({
        target: "production",
        projectName: "my-site",
        deploymentUrl: "https://my-site-abc123-team.vercel.app",
        aliases: ["my-site.vercel.app", "app.example.com"],
        readyState: "READY",
      }),
    ).toBe("https://app.example.com");

    expect(
      resolveDeploymentPublicUrl({
        target: "production",
        projectName: "my-site",
        deploymentUrl: "https://my-site-abc123-team.vercel.app",
        aliases: ["my-site-git-main.vercel.app", "my-site.vercel.app"],
        readyState: "READY",
      }),
    ).toBe("https://my-site.vercel.app");
  });

  test("uses deployment URL for preview deployments", () => {
    expect(
      resolveDeploymentPublicUrl({
        target: "preview",
        projectName: "my-site",
        deploymentUrl: "https://my-site-abc123-team.vercel.app",
        aliases: ["my-site.vercel.app"],
        readyState: "READY",
      }),
    ).toBe("https://my-site-abc123-team.vercel.app");
  });

  test("sanitizes dots and punctuation out of project names", () => {
    expect(
      sanitizeVercelProjectName("Clone entry-agents.dev Landing Page"),
    ).toBe("clone-entry-agents-dev-landing-page");
  });
});
