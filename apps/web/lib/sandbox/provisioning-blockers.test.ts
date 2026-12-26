import { describe, expect, test } from "bun:test";
import {
  classifyProvisioningBlocker,
  getUnchangedProvisioningBlocker,
} from "./provisioning-blockers";

const githubError = "Connect GitHub to access repositories";
const boxdError =
  "boxd workspace is missing a stable machine name; reprovision the session";
const failed = {
  lifecycleState: "failed",
  lifecycleError: githubError,
  cloneUrl: "https://github.com/example/repo.git",
  sandboxState: null,
};

describe("deterministic sandbox provisioning blockers", () => {
  test("only exact verified permanent error families are terminal", () => {
    expect(classifyProvisioningBlocker(githubError)).toBe(
      "missing-github-token",
    );
    expect(classifyProvisioningBlocker(boxdError)).toBe(
      "invalid-boxd-identity",
    );
    expect(
      classifyProvisioningBlocker("HTTP 502 backend unavailable"),
    ).toBeNull();
    expect(
      classifyProvisioningBlocker(`unexpected: ${githubError}`),
    ).toBeNull();
  });

  test("missing token prevents automatic kick until the credential is usable", async () => {
    let tokenChecks = 0;
    const hasToken = async () => {
      tokenChecks++;
      return false;
    };
    expect(await getUnchangedProvisioningBlocker(failed, hasToken)).toBe(
      "missing-github-token",
    );
    expect(tokenChecks).toBe(1);
    expect(
      await getUnchangedProvisioningBlocker(failed, async () => true),
    ).toBeNull();
    expect(
      await getUnchangedProvisioningBlocker(
        { ...failed, cloneUrl: null },
        hasToken,
      ),
    ).toBeNull();
    expect(
      await getUnchangedProvisioningBlocker(
        { ...failed, readOnlyGithub: true },
        hasToken,
      ),
    ).toBeNull();
    expect(tokenChecks).toBe(1);
  });

  test("legacy invalid Boxd identity blocks automatic retry without looking up or guessing a machine", async () => {
    const legacy = { ...failed, lifecycleError: boxdError };
    const noTokenLookup = async () => {
      throw new Error("unexpected token lookup");
    };
    for (const sandboxState of [
      { type: "boxd" },
      { type: "boxd", machineId: "existing", machineName: "entry-undefined" },
    ]) {
      expect(
        await getUnchangedProvisioningBlocker(
          { ...legacy, sandboxState },
          noTokenLookup,
        ),
      ).toBe("invalid-boxd-identity");
    }
    expect(
      await getUnchangedProvisioningBlocker(
        {
          ...legacy,
          sandboxState: { type: "boxd", machineName: "verified-name" },
        },
        noTokenLookup,
      ),
    ).toBeNull();
    expect(
      await getUnchangedProvisioningBlocker(
        { ...legacy, sandboxState: null },
        noTokenLookup,
      ),
    ).toBeNull();
  });

  test("a changed lifecycle or unrelated temporary failure remains retryable", async () => {
    const noTokenLookup = async () => {
      throw new Error("unexpected token lookup");
    };
    expect(
      await getUnchangedProvisioningBlocker(
        { ...failed, lifecycleState: "provisioning" },
        noTokenLookup,
      ),
    ).toBeNull();
    expect(
      await getUnchangedProvisioningBlocker(
        { ...failed, lifecycleError: "timeout" },
        noTokenLookup,
      ),
    ).toBeNull();
  });
});
