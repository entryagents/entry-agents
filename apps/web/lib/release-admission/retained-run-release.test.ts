import { expect, test } from "bun:test";
import { observeRetainedRunRelease } from "./retained-run-release";

const expected = {
  runId: "wrun-fixture",
  workflowName: "workflow//fixture//release",
};
const row = { ...expected, deploymentId: `entry-${"a".repeat(40)}` };

test("reads only exact retained run metadata, never mutable attributes or payload", async () => {
  let requests = 0;
  const reader = {
    runs: {
      get: async (id: string, options: unknown) => {
        requests++;
        expect(id).toBe(expected.runId);
        expect(options).toEqual({ resolveData: "none" });
        return row;
      },
    },
  };
  expect(await observeRetainedRunRelease(reader, expected)).toEqual({
    kind: "observed",
    ...row,
    releaseSha: "a".repeat(40),
  });
  expect(requests).toBe(1);
});

test("unmarked or malformed releases, wrong identity, unavailable reads and invalid input stay unverified", async () => {
  for (const invalid of [
    { ...row, deploymentId: "latest" },
    { ...row, deploymentId: "private-install" },
    { ...row, deploymentId: `entry-${"a".repeat(40)}\n` },
    { ...row, deploymentId: `entry-${"0".repeat(40)}` },
    { ...row, deploymentId: `entry-${"A".repeat(40)}` },
    { ...row, runId: "wrong-run" },
    { ...row, workflowName: "wrong-workflow" },
  ]) {
    expect(
      await observeRetainedRunRelease(
        { runs: { get: async () => invalid } },
        expected,
      ),
    ).toEqual({
      kind: "unverified",
    });
  }
  let reads = 0;
  const unavailable = {
    runs: {
      get: async () => {
        reads++;
        throw new Error("fixture unavailable");
      },
    },
  };
  expect(await observeRetainedRunRelease(unavailable, expected)).toEqual({
    kind: "unverified",
  });
  expect(
    await observeRetainedRunRelease(unavailable, { ...expected, runId: "" }),
  ).toEqual({ kind: "unverified" });
  expect(
    await observeRetainedRunRelease(unavailable, {
      ...expected,
      workflowName: "a".repeat(257),
    }),
  ).toEqual({ kind: "unverified" });
  expect(reads).toBe(1);
});
