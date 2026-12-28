import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseBuildIdentity } from "./release-build-identity.ts";

const a = "a".repeat(40);
const b = "b".repeat(40);

test("ordinary development, CI and Vercel keep Next's defaults", () => {
  assert.deepEqual(releaseBuildIdentity({}), {});
  assert.deepEqual(releaseBuildIdentity({ NEXT_DEPLOYMENT_ID: "" }), {});
  assert.deepEqual(
    releaseBuildIdentity({ NEXT_DEPLOYMENT_ID: "dpl_platform", VERCEL: "1" }),
    {},
  );
});

test("exact immutable release IDs differ and enable navigation skew protection", async () => {
  const configA = releaseBuildIdentity({ ENTRY_SELF_HOST_RELEASE_SHA: a });
  const configB = releaseBuildIdentity({
    ENTRY_SELF_HOST_RELEASE_SHA: b,
    NEXT_DEPLOYMENT_ID: `entry-${b}`,
  });
  assert.equal(configA.deploymentId, `entry-${a}`);
  assert.equal(await configA.generateBuildId?.(), `entry-${a}`);
  assert.equal(configB.deploymentId, `entry-${b}`);
  assert.equal(await configB.generateBuildId?.(), `entry-${b}`);
  assert.notEqual(
    await configA.generateBuildId?.(),
    await configB.generateBuildId?.(),
  );
});

test("reject invalid or conflicting self-host release identities", () => {
  for (const sha of ["", "short", "A".repeat(40), "0".repeat(40), a + "/"]) {
    assert.throws(() =>
      releaseBuildIdentity({ ENTRY_SELF_HOST_RELEASE_SHA: sha }),
    );
  }
  assert.throws(() =>
    releaseBuildIdentity({ NEXT_DEPLOYMENT_ID: `entry-${a}` }),
  );
  assert.throws(() =>
    releaseBuildIdentity({
      ENTRY_SELF_HOST_RELEASE_SHA: a,
      NEXT_DEPLOYMENT_ID: `entry-${b}`,
    }),
  );
  assert.throws(() =>
    releaseBuildIdentity({
      ENTRY_SELF_HOST_RELEASE_SHA: a,
      NEXT_DEPLOYMENT_ID: "",
    }),
  );
});
