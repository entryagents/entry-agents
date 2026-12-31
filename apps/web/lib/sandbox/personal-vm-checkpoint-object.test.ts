import { expect, test } from "bun:test";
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
} from "./personal-vm-restore-intent";
import { verifyPersonalCheckpointObject } from "./personal-vm-checkpoint-object";

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

test("actual signed loopback GET verifies only one exact scoped checkpoint and fails closed on incorrect object or response", async () => {
  const dir = await mkdtemp(join(tmpdir(), "entry-personal-object-fixture-"));
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const archive = async (
      scope: PersonalArchivePointer["scope"],
      contents: string,
    ) => {
      const root = join(dir, scope.id);
      await mkdir(root);
      await writeFile(join(root, "scope.txt"), contents);
      const file = join(dir, `${scope.id}.tar.gz`);
      const packed = spawnSync("tar", ["-czf", file, "-C", root, "scope.txt"]);
      expect(packed.status).toBe(0);
      expect(
        spawnSync("tar", ["-xOzf", file, "scope.txt"], { encoding: "utf8" })
          .stdout,
      ).toBe(contents);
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
      | "chunked-excess"
      | "chunked-exact";
    let mode: Mode = "ok";
    const requests: string[] = [];
    let redirectRequests = 0;
    let streamClosed = false;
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
        mode !== "short-chunked"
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
      } else if (mode === "chunked-excess") {
        // Do not continue sending after the client's bounded reader refuses.
        response.on("close", () => {
          streamClosed = true;
        });
        response.write(object.bytes);
        response.write(Buffer.alloc(1));
        // A client without an enforced cap would wait for this eventual end.
        const timer = setTimeout(() => response.end(), 4_000);
        response.on("close", () => clearTimeout(timer));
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
      expect(receipt).toEqual(object.pointer);
      expect(Object.isFrozen(receipt)).toBe(true);
      expect(Object.isFrozen(receipt?.scope)).toBe(true);
      expect(requests.slice(before)).toEqual([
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
      [chat.pointer, { ...chat.pointer, bytes: chat.pointer.bytes + 1 }, 1024],
      [chat.pointer, { ...chat.pointer, sha256: "a".repeat(64) }, 1024],
      [{ ...chat.pointer, key: "legacy/latest.tar.gz" }, chat.pointer, 1024],
      [chat.pointer, chat.pointer, 1],
      [chat.pointer, chat.pointer, Number.NaN],
    ] as const) {
      expect(
        await verifyPersonalCheckpointObject(config, expected, offered, max),
      ).toBeNull();
    }
    expect(requests.length).toBe(beforeInvalid);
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
      "chunked-excess",
    ];
    for (const rejected of rejectedModes) {
      mode = rejected;
      const before = requests.length;
      expect(
        await verifyPersonalCheckpointObject(
          config,
          chat.pointer,
          chat.pointer,
          1024,
        ),
      ).toBeNull();
      // Bun/Node transport may retry an interrupted connection to the same
      // URL. Never allow a sibling, alternate checkpoint or redirect.
      const requested = requests.slice(before);
      expect(requested.length).toBeGreaterThanOrEqual(1);
      expect(requested.length).toBeLessThanOrEqual(2);
      expect(
        requested.every((url) => url === `/fixture-bucket/${chat.pointer.key}`),
      ).toBe(true);
    }
    expect(redirectRequests).toBe(0);
    // The bounded reader cancels an oversized chunked stream before delayed end.
    for (let attempt = 0; !streamClosed && attempt < 50; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(streamClosed).toBe(true);
    mode = "chunked-exact";
    expect(
      await verifyPersonalCheckpointObject(
        config,
        chat.pointer,
        chat.pointer,
        1024,
      ),
    ).toEqual(chat.pointer);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
