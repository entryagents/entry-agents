import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { verifyPersonalCheckpointObject } from "./personal-vm-checkpoint-object";
import { personalArchiveKey } from "./personal-vm-restore-intent";

test("Bun runtime refuses dormant native transport without an HTTP request", async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(500).end();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const base = {
      ownerId: "owner-fixture",
      scope: { kind: "chat" as const, id: "chat-A" },
      sourceGeneration: "generation",
      writeId: "write",
    };
    const pointer = {
      ...base,
      key: personalArchiveKey(base)!,
      bytes: 1,
      sha256: "a".repeat(64),
    };
    expect(
      await verifyPersonalCheckpointObject(
        {
          accountId: "fixture",
          accessKeyId: "fixture",
          secretAccessKey: "fixture",
          bucket: "fixture",
          endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        },
        pointer,
        pointer,
        1024,
      ),
    ).toBeNull();
    expect(requests).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("native Node 24 proof verifies exact bytes and closes the actual HTTP socket", () => {
  // CI runs Bun 1.3.12, whose compatibility HTTP client can drain the socket
  // after cancel. Exercise the production Node 24 transport in its real runtime.
  const fixture = fileURLToPath(
    new URL("personal-vm-checkpoint-object.node-fixture.ts", import.meta.url),
  );
  const result = spawnSync(
    "node",
    ["--experimental-strip-types", "--test", fixture],
    {
      encoding: "utf8",
      timeout: 20_000,
      env: { PATH: process.env.PATH ?? "", LANG: "C.UTF-8", NODE_ENV: "test" },
    },
  );
  expect(result.error).toBeUndefined();
  if (result.status !== 0)
    throw new Error(`${result.stdout}\n${result.stderr}`);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("pass 1");
}, 25_000);
