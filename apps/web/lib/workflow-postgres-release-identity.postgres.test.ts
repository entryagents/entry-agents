import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const raw = process.env.QUEUE_CONTINUITY_TEST_PORT;
const port = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 0;

test.skipIf(raw === undefined)(
  "native Node 24 retained-release hook affinity on explicitly disposable localhost PostgreSQL",
  () => {
    if (!(port > 0 && port <= 65535))
      throw new Error("Explicit valid disposable localhost port required");
    // CI uses Bun 1.3.12, which cannot perform the actual SDK sealed-box
    // X25519 deriveBits used by resumeHook. Use the production Node runtime
    // rather than mocking encryption or silently omitting hook delivery.
    const fixture = fileURLToPath(
      new URL(
        "__fixtures__/workflow-postgres-release-identity.node-fixture.ts",
        import.meta.url,
      ),
    );
    const result = spawnSync(
      "node",
      ["--experimental-strip-types", "--test", fixture],
      {
        encoding: "utf8",
        timeout: 35_000,
        env: {
          PATH: process.env.PATH ?? "",
          LANG: "C.UTF-8",
          NODE_ENV: "test",
          QUEUE_CONTINUITY_TEST_PORT: String(port),
          QUEUE_CONTINUITY_TEST_USER:
            process.env.QUEUE_CONTINUITY_TEST_USER ?? "postgres",
        },
      },
    );
    expect(result.error).toBeUndefined();
    if (result.status !== 0)
      throw new Error(`${result.stdout}\n${result.stderr}`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pass 1");
    expect(result.stdout).toContain("Synthetic worker delivery counts");
    expect(result.stdout).toContain(
      "Both valid releases; default and latest queue alias still target retained producer",
    );
    expect(result.stdout).toContain(
      "Exact release continuation/current and committed unknown-start evidence",
    );
  },
  40_000,
);
