import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

let minted = "ghs_token";
let revoked = 0;
mock.module("server-only", () => ({}));
mock.module("./app", () => ({
  mintReadOnlyInstallationToken: async () => minted,
  revokeInstallationToken: async () => {
    revoked += 1;
  },
}));

const realFetch = globalThis.fetch;
let fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

beforeEach(() => {
  minted = "ghs_token";
  revoked = 0;
  fetchImpl = async () => Response.json({ permission: "read" });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetchImpl(String(input), init)) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const permPromise = import("./review-permission");
async function canTriggerReview(
  p: Parameters<typeof import("./review-permission").canTriggerReview>[0],
) {
  const m = await permPromise;
  return m.canTriggerReview(p);
}

const base = {
  installationId: 1,
  repoOwner: "o",
  repoName: "r",
  githubLogin: "u",
};

describe("canTriggerReview", () => {
  test("OWNER passes without calling the API", async () => {
    let called = false;
    fetchImpl = async () => {
      called = true;
      return Response.json({});
    };
    expect(
      await canTriggerReview({ ...base, authorAssociation: "OWNER" }),
    ).toBe(true);
    expect(called).toBe(false);
  });

  test("MEMBER / COLLABORATOR no longer short-circuit (read-only must fail)", async () => {
    for (const association of [
      "MEMBER",
      "COLLABORATOR",
      "CONTRIBUTOR",
      "NONE",
    ]) {
      fetchImpl = async () => Response.json({ permission: "read" });
      expect(
        await canTriggerReview({ ...base, authorAssociation: association }),
      ).toBe(false);
    }
  });

  // GitHub maps maintain->write and triage->read in the legacy "permission"
  // field; "role_name" carries the real role. Tests use real API shapes.
  test.each([
    ["admin", "admin"],
    ["write", "maintain"],
    ["write", "write"],
    ["read", "triage"], // triage appears as permission=read, role_name=triage
  ])("role %s (%s) passes", async (permission, role_name) => {
    fetchImpl = async () => Response.json({ permission, role_name });
    expect(await canTriggerReview(base)).toBe(true);
  });

  test.each([
    ["read", "read"],
    ["none", "none"],
    ["read", "custom-reader"],
  ])("role %s (%s) is denied", async (permission, role_name) => {
    fetchImpl = async () => Response.json({ permission, role_name });
    expect(await canTriggerReview(base)).toBe(false);
  });

  test("legacy response without role_name uses base permission", async () => {
    fetchImpl = async () => Response.json({ permission: "write" });
    expect(await canTriggerReview(base)).toBe(true);
    fetchImpl = async () => Response.json({ permission: "read" });
    expect(await canTriggerReview(base)).toBe(false);
  });

  test("missing login or installation denies without calling API", async () => {
    let called = false;
    fetchImpl = async () => {
      called = true;
      return Response.json({});
    };
    expect(await canTriggerReview({ ...base, githubLogin: null })).toBe(false);
    expect(await canTriggerReview({ ...base, installationId: null })).toBe(
      false,
    );
    expect(called).toBe(false);
  });

  test("API error denies and token is always revoked", async () => {
    fetchImpl = async () => new Response("nope", { status: 404 });
    expect(await canTriggerReview(base)).toBe(false);
    expect(revoked).toBe(1);
  });

  test("no token denies", async () => {
    minted = "";
    expect(await canTriggerReview(base)).toBe(false);
  });
});

describe("permission token scope", () => {
  test("uses a metadata-only installation token (enough for collaborators/permission per GitHub docs)", async () => {
    // Verified live: GET /repos/{o}/{r}/collaborators/{login}/permission
    // answers 200 with a metadata-only installation token, so minting a
    // broader (administration) token is unnecessary.
    const src = await Bun.file(
      new URL("review-permission.ts", import.meta.url),
    ).text();
    expect(src).toContain("mintReadOnlyInstallationToken");
    expect(src).not.toContain("administration");
  });
});
