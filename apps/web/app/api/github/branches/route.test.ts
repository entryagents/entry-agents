import { afterEach, describe, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

let token: string | null = null;
let signedIn = true;
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () =>
    signedIn ? { user: { id: "fixture-user" } } : null,
}));
mock.module("@/lib/github/token", () => ({
  getUserGitHubToken: async () => token,
}));

const { GET } = await import("./route");
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  token = null;
  signedIn = true;
});
const request = (params: string) =>
  new NextRequest(
    `http://localhost/api/github/branches?owner=fixture&repo=repo&${params}`,
  );
function fixture(
  options: {
    pages?: number;
    failPage?: number;
    failStatus?: number;
    refs?: string[];
    blank?: boolean;
    status?: number;
  } = {},
) {
  const calls: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    calls.push(url);
    if (url.pathname.endsWith("/repo"))
      return Response.json({ default_branch: "trunk" });
    if (url.pathname.includes("/matching-refs/")) {
      if (options.status) return Response.json({}, { status: options.status });
      return Response.json(
        (options.refs ?? []).map((name) => ({ ref: `refs/heads/${name}` })),
      );
    }
    const page = Number(url.searchParams.get("page"));
    if (page === options.failPage)
      return Response.json({}, { status: options.failStatus ?? 429 });
    if (options.blank || page > (options.pages ?? 50)) return Response.json([]);
    const count = Number(url.searchParams.get("per_page"));
    return Response.json(
      Array.from({ length: count }, (_, i) => ({
        name: `fixture-${page}-${i}`,
      })),
    );
  }) as typeof fetch;
  return calls;
}

describe("bounded new-chat branch transport", () => {
  test.each([false, true])(
    "bounded page and authoritative default (token=%s)",
    async (authenticated) => {
      token = authenticated ? "fixture-only" : null;
      const calls = fixture();
      const response = await GET(request("limit=50"));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(calls.length).toBe(2);
      expect(calls[1]?.searchParams.get("per_page")).toBe("50");
      expect(body.branches.length).toBe(50);
      expect(body.branches[0]).toBe("trunk");
      expect(body.defaultBranch).toBe("trunk");
      expect(body.incomplete).toBe(true);
    },
  );
  test("old unlimited route proof and failed later page incomplete", async () => {
    token = "fixture-only";
    let calls = fixture();
    let body = await (await GET(request(""))).json();
    expect(calls.length).toBe(51);
    expect(body.branches.length).toBe(5000);
    expect(body.defaultBranch).toBe("trunk");
    expect(body.incomplete).toBe(true);
    token = null;
    calls = fixture();
    body = await (await GET(request(""))).json();
    expect(calls.length).toBe(11);
    expect(body.branches.length).toBe(1000);
    expect(body.incomplete).toBe(true);
    token = "fixture-only";
    calls = fixture({ failPage: 2 });
    body = await (await GET(request(""))).json();
    expect(calls.length).toBe(3);
    expect(body.branches.length).toBe(100);
    expect(body.incomplete).toBe(true);
  });
  test("prefix query uses bounded return and unavailable never means empty", async () => {
    let calls = fixture({ refs: ["feature/team/remote"] });
    let body = await (
      await GET(request("limit=50&query=feature%2Fteam"))
    ).json();
    expect(calls.length).toBe(2);
    expect(calls[1]?.pathname).toContain("matching-refs/heads/feature%2Fteam");
    expect(body.branches).toEqual(["feature/team/remote"]);
    expect(body.incomplete).toBe(false);
    for (const status of [401, 404, 429]) {
      calls = fixture({ status });
      expect((await GET(request("limit=50&query=feature"))).status).toBe(500);
      expect(calls.length).toBe(2);
    }
  });
  test("blank repo and first-page failure remain distinct", async () => {
    let calls = fixture({ blank: true });
    const body = await (await GET(request("limit=50"))).json();
    expect(body.branches).toEqual([]);
    expect(body.defaultBranch).toBe("trunk");
    expect(body.incomplete).toBe(false);
    expect(calls.length).toBe(2);
    calls = fixture({ failPage: 1 });
    expect((await GET(request("limit=50"))).status).toBe(500);
    expect(calls.length).toBe(2);
    signedIn = false;
    expect((await GET(request("limit=50"))).status).toBe(401);
    expect(calls.length).toBe(2);
  });
});
