import assert from "node:assert/strict";
import test from "node:test";
import {
  describePersonalVmBrokerMember,
  PERSONAL_VM_BROKER_CONTRACT_VERSION,
} from "./personal-vm-broker-contract.ts";

test("every staged member is classified but remains unavailable to dispatch", () => {
  const groups = {
    "derived-metadata": ["type", "workingDirectory", "environmentDetails"],
    "foreground-broker": [
      "currentBranch",
      "readWorkspaceFile",
      "writeWorkspaceFile",
      "readFile",
      "readFileBuffer",
      "writeFile",
      "writeFileBuffer",
      "stat",
      "access",
      "mkdir",
      "readdir",
      "exec",
      "killCommand",
    ],
    "deferred-broker": [
      "execDetached",
      "domain",
      "exposePort",
      "unexposePort",
      "listExposedPorts",
      "exposeProxy",
      "listProxies",
    ],
    "owner-controller": [
      "expiresAt",
      "timeout",
      "stop",
      "destroy",
      "extendTimeout",
      "resize",
      "setEgressAllow",
      "getInfo",
      "getState",
    ],
    unavailable: [
      "env",
      "hooks",
      "host",
      "setGitHubAuthToken",
      "setVercelAuthToken",
      "packWorkspacePayload",
      "restoreWorkspacePayload",
      "snapshot",
      "createCheckpoint",
      "listCheckpoints",
      "restoreCheckpoint",
      "deleteCheckpoint",
      "fork",
      "getLogs",
    ],
  } as const;
  assert.equal(PERSONAL_VM_BROKER_CONTRACT_VERSION, 1);
  for (const [disposition, members] of Object.entries(groups)) {
    for (const member of members) {
      const result = describePersonalVmBrokerMember(member);
      assert.deepEqual(result, { disposition, dispatchAllowed: false });
      assert.ok(Object.isFrozen(result));
    }
  }
});

test("unknown names, inherited keys and caller supplied objects cannot select another mode", () => {
  for (const member of [
    null,
    undefined,
    false,
    0,
    {},
    ["exec"],
    "constructor",
    "__proto__",
    "toString",
    "Exec",
    "exec ",
    "__defineGetter__",
    "newProviderMethod",
    { member: "exec", dispatchAllowed: true },
  ]) {
    assert.deepEqual(describePersonalVmBrokerMember(member), {
      disposition: "unavailable",
      dispatchAllowed: false,
    });
  }
});
