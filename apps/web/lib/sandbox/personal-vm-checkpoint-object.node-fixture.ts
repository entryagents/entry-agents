import assert from "node:assert/strict";
import test from "node:test";
import { createServer as createHttpsServer } from "node:https";
import { r2VerifyObjectDigestBoundedTransport } from "./r2-workspace.ts";
import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import {
  personalArchiveKey,
  type PersonalArchivePointer,
} from "./personal-vm-restore-intent.ts";
import { verifyPersonalCheckpointObject } from "./personal-vm-checkpoint-object.ts";

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

test(
  "actual native Node 24 signed loopback checkpoint GET",
  { timeout: 15_000 },
  async () => {
    assert.equal(process.versions.node.split(".")[0], "24");
    assert.equal(process.versions.bun, undefined);
    const dir = await mkdtemp(join(tmpdir(), "entry-personal-object-fixture-"));
    let server: ReturnType<typeof createServer> | undefined;
    let tlsServer: ReturnType<typeof createHttpsServer> | undefined;
    try {
      const archive = async (
        scope: PersonalArchivePointer["scope"],
        contents: string,
      ) => {
        const root = join(dir, scope.id);
        await mkdir(root);
        await writeFile(join(root, "scope.txt"), contents);
        const file = join(dir, `${scope.id}.tar.gz`);
        const packed = spawnSync("tar", [
          "-czf",
          file,
          "-C",
          root,
          "scope.txt",
        ]);
        assert.equal(packed.status, 0);
        assert.equal(
          spawnSync("tar", ["-xOzf", file, "scope.txt"], { encoding: "utf8" })
            .stdout,
          contents,
        );
        const bytes = await readFile(file);
        const identity = {
          ownerId: "owner-fixture",
          scope,
          sourceGeneration: "generation-fixture",
          writeId: `write-${scope.id}`,
        };
        const pointer = {
          ...identity,
          key: personalArchiveKey(identity)!,
          bytes: bytes.byteLength,
          sha256: digest(bytes),
        };
        return { bytes, pointer };
      };
      const chat = await archive(
        { kind: "chat", id: "chat-A" },
        "private chat fixture",
      );
      const project = await archive(
        { kind: "project", id: "project-A" },
        "project fixture",
      );
      const other = await archive(
        { kind: "chat", id: "chat-B" },
        "sibling fixture",
      );
      const objects = new Map(
        [chat, project, other].map((object) => [
          `/fixture-bucket/${object.pointer.key}`,
          object,
        ]),
      );
      type Mode =
        | "ok"
        | "missing"
        | "forbidden"
        | "partial-status"
        | "redirect"
        | "wrong-write"
        | "missing-write"
        | "wrong-length"
        | "wrong-digest"
        | "short-body"
        | "short-chunked"
        | "unframed-exact"
        | "chunked-excess"
        | "held"
        | "chunked-exact";
      let mode: Mode = "ok";
      const requests: string[] = [];
      let redirectRequests = 0;
      let heldResponse: ServerResponse | undefined;
      let disconnect: Promise<void> | undefined;
      const hold = (response: ServerResponse) => {
        heldResponse = response;
        disconnect = new Promise<void>((resolve) =>
          response.once("close", resolve),
        );
      };
      const waitForDisconnect = async () => {
        assert.ok(disconnect);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            disconnect,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      "native transport did not disconnect held response",
                    ),
                  ),
                3000,
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const serve = (response: ServerResponse, object: typeof chat) => {
        if (mode === "missing" || mode === "forbidden") {
          response.writeHead(mode === "missing" ? 404 : 403).end();
          return;
        }
        if (mode === "redirect") {
          response.writeHead(302, { location: "/redirect-target" }).end();
          return;
        }
        const headers: Record<string, string | number> = {
          "content-type": "application/gzip",
          "x-amz-meta-write-id":
            mode === "wrong-write" ? "wrong" : object.pointer.writeId,
        };
        if (mode === "missing-write") delete headers["x-amz-meta-write-id"];
        if (
          mode !== "chunked-excess" &&
          mode !== "chunked-exact" &&
          mode !== "short-chunked" &&
          mode !== "unframed-exact" &&
          mode !== "held"
        ) {
          headers["content-length"] =
            mode === "wrong-length"
              ? object.pointer.bytes + 1
              : object.pointer.bytes;
        }
        response.writeHead(mode === "partial-status" ? 206 : 200, headers);
        if (mode === "short-body") {
          response.flushHeaders();
          response.write(object.bytes.subarray(0, 5));
          const timer = setTimeout(() => response.destroy(), 20);
          response.on("close", () => clearTimeout(timer));
        } else if (mode === "short-chunked") {
          response.end(object.bytes.subarray(0, 5));
        } else if (mode === "unframed-exact") {
          response.flushHeaders();
          response.write(object.bytes);
          const timer = setTimeout(() => response.destroy(), 20);
          response.on("close", () => clearTimeout(timer));
        } else if (mode === "chunked-excess") {
          hold(response);
          response.write(object.bytes);
          response.write(Buffer.alloc(1));
          // Never end the response: refusal must happen before EOF and close
          // must be the native client's socket destruction, not our timer.
        } else if (mode === "held") {
          hold(response);
          response.flushHeaders();
          response.write(object.bytes.subarray(0, 5));
        } else if (mode === "wrong-digest") {
          const changed = Buffer.from(object.bytes);
          changed[changed.length - 1] ^= 1;
          response.end(changed);
        } else {
          response.end(object.bytes);
        }
      };
      server = createServer((request, response) => {
        requests.push(request.url ?? "");
        if (request.url === "/redirect-target") {
          redirectRequests++;
          response.writeHead(500).end();
          return;
        }
        if (request.method !== "GET") {
          response.writeHead(405).end();
          return;
        }
        // The real Entry signer must send signed headers using synthetic keys.
        if (
          !request.headers.authorization?.startsWith(
            "AWS4-HMAC-SHA256 Credential=fixture-key/",
          ) ||
          !request.headers["x-amz-date"] ||
          !request.headers["x-amz-content-sha256"]
        ) {
          response.writeHead(403).end();
          return;
        }
        const object = objects.get(request.url ?? "");
        if (!object) {
          response.writeHead(404).end();
          return;
        }
        serve(response, object);
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(0, "127.0.0.1", resolve);
      });
      const config = {
        accountId: "fixture-account",
        accessKeyId: "fixture-key",
        secretAccessKey: "fixture-only-not-a-credential",
        bucket: "fixture-bucket",
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      };
      for (const object of [chat, project, other]) {
        const before = requests.length;
        const receipt = await verifyPersonalCheckpointObject(
          config,
          object.pointer,
          object.pointer,
          1024 * 1024,
        );
        assert.deepEqual(receipt, object.pointer);
        assert.ok(Object.isFrozen(receipt));
        assert.ok(Object.isFrozen(receipt?.scope));
        assert.deepEqual(requests.slice(before), [
          `/fixture-bucket/${object.pointer.key}`,
        ]);
      }
      const beforeInvalid = requests.length;
      for (const [expected, offered, max] of [
        [chat.pointer, project.pointer, 1024],
        [chat.pointer, other.pointer, 1024],
        [chat.pointer, { ...chat.pointer, ownerId: "different-owner" }, 1024],
        [chat.pointer, { ...chat.pointer, sourceGeneration: "stale" }, 1024],
        [chat.pointer, { ...chat.pointer, writeId: "stale" }, 1024],
        [chat.pointer, { ...chat.pointer, key: project.pointer.key }, 1024],
        [chat.pointer, { ...chat.pointer, key: "legacy/latest.tar.gz" }, 1024],
        [chat.pointer, { ...chat.pointer, sha256: "x".repeat(64) }, 1024],
        [
          chat.pointer,
          { ...chat.pointer, sha256: chat.pointer.sha256 + "\n" },
          1024,
        ],
        [chat.pointer, { ...chat.pointer, bytes: 0 }, 1024],
        [
          chat.pointer,
          { ...chat.pointer, bytes: chat.pointer.bytes + 1 },
          1024,
        ],
        [chat.pointer, { ...chat.pointer, sha256: "a".repeat(64) }, 1024],
        [{ ...chat.pointer, key: "legacy/latest.tar.gz" }, chat.pointer, 1024],
        [chat.pointer, chat.pointer, 1],
        [chat.pointer, chat.pointer, Number.NaN],
      ] as const) {
        assert.equal(
          await verifyPersonalCheckpointObject(config, expected, offered, max),
          null,
        );
      }
      assert.equal(requests.length, beforeInvalid);
      const rejectedModes: Mode[] = [
        "missing",
        "forbidden",
        "partial-status",
        "redirect",
        "wrong-write",
        "missing-write",
        "wrong-length",
        "wrong-digest",
        "short-body",
        "short-chunked",
        "unframed-exact",
        "chunked-excess",
      ];
      for (const rejected of rejectedModes) {
        mode = rejected;
        const before = requests.length;
        assert.equal(
          await verifyPersonalCheckpointObject(
            config,
            chat.pointer,
            chat.pointer,
            1024,
          ),
          null,
        );
        // Native Node request does not retry or follow redirects.
        assert.deepEqual(requests.slice(before), [
          `/fixture-bucket/${chat.pointer.key}`,
        ]);
      }
      assert.equal(redirectRequests, 0);
      // The connection is really closed while the oversized response is still
      // held open; no EOF or fixture cleanup is needed to make it refuse.
      await waitForDisconnect();
      assert.equal(heldResponse?.writableEnded, false);
      mode = "chunked-exact";
      assert.deepEqual(
        await verifyPersonalCheckpointObject(
          config,
          chat.pointer,
          chat.pointer,
          1024,
        ),
        chat.pointer,
      );
      // Exercise the same native deadline with a lower fixture-only timeout.
      mode = "held";
      assert.equal(
        await r2VerifyObjectDigestBoundedTransport(
          config,
          chat.pointer.key,
          chat.pointer.bytes,
          chat.pointer.sha256,
          chat.pointer.writeId,
          100,
        ),
        false,
      );
      await waitForDisconnect();
      assert.equal(heldResponse?.writableEnded, false);
      const beforeUnsupported = requests.length;
      assert.equal(
        await verifyPersonalCheckpointObject(
          {
            ...config,
            endpoint: config.endpoint.replace("127.0.0.1", "localhost"),
          },
          chat.pointer,
          chat.pointer,
          1024,
        ),
        null,
      );
      assert.equal(requests.length, beforeUnsupported);
      // A self-signed HTTPS loopback server is not trusted even if the ambient
      // process flag is misconfigured. Explicit rejectUnauthorized must win.
      const certFile = join(dir, "tls-cert.pem"),
        keyFile = join(dir, "tls-key.pem");
      const generated = spawnSync("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ]);
      assert.equal(generated.status, 0);
      let tlsRequests = 0;
      tlsServer = createHttpsServer(
        { key: await readFile(keyFile), cert: await readFile(certFile) },
        (_req, res) => {
          tlsRequests++;
          res.writeHead(200).end();
        },
      );
      await new Promise<void>((resolve, reject) => {
        tlsServer!.once("error", reject);
        tlsServer!.listen(0, "127.0.0.1", resolve);
      });
      const ambient = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      try {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
        const tlsConfig = {
          ...config,
          endpoint: `https://127.0.0.1:${(tlsServer.address() as AddressInfo).port}`,
        };
        assert.equal(
          await verifyPersonalCheckpointObject(
            tlsConfig,
            chat.pointer,
            chat.pointer,
            1024,
          ),
          null,
        );
        assert.equal(tlsRequests, 0);
      } finally {
        if (ambient === undefined)
          delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = ambient;
      }
    } finally {
      if (tlsServer) {
        tlsServer.closeAllConnections();
        await new Promise<void>((resolve) => tlsServer!.close(() => resolve()));
      }
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
