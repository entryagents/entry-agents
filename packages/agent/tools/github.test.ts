import { describe, expect, mock, test } from "bun:test";
import { githubCliTool } from "./github";

describe("GitHub review tool policy", () => {
  test("read-only mode denies generic API and CLI actions without invoking any host side effects", async () => {
    const request = mock(async () => ({ success: true }));
    const createPullRequest = mock(async () => ({ success: true }));
    const commitAndPush = mock(async () => ({ committed: true, pushed: true }));
    const cli = mock(async () => ({ success: true }));
    const options = {
      toolCallId: "review",
      messages: [],
      experimental_context: {
        model: "fixture",
        github: {
          hasRepo: true,
          readOnly: true,
          request,
          createPullRequest,
          commitAndPush,
          cli,
        },
      },
    };
    const execute = githubCliTool().execute!;
    for (const input of [
      { action: "commit_and_push" as const },
      { action: "create_pr" as const },
      { action: "cli" as const, args: "pr merge 1" },
      ...(["GET", "POST", "PATCH", "PUT", "DELETE"] as const).map((method) => ({
        action: "api" as const,
        method,
        path: "pulls/1",
      })),
    ]) {
      expect(await execute(input, options)).toMatchObject({
        success: false,
        error: expect.stringContaining("Read-only"),
      });
    }
    expect(commitAndPush).not.toHaveBeenCalled();
    expect(createPullRequest).not.toHaveBeenCalled();
    expect(cli).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(
      await execute({ action: "api", path: "pulls/1" }, options),
    ).toMatchObject({ success: false });
    expect(request).not.toHaveBeenCalled();
  });
});
