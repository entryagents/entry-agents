import { expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildVerifiedArchiveCommand } from "./verified-archive-command";

test("verified archive preserves hidden, large and nested files and detects readback corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "entry-verified-test-"));
  try {
    const bin = join(dir, "bin"),
      remote = join(dir, "remote.tar.gz"),
      restore = join(dir, "restore"),
      workspace = join(dir, "workspace");
    mkdirSync(workspace);
    mkdirSync(bin);
    mkdirSync(restore);
    mkdirSync(join(workspace, "node_modules"));
    writeFileSync(join(workspace, ".hidden"), "secret fixture");
    writeFileSync(
      join(workspace, "node_modules", "important"),
      Buffer.alloc(2_000_000, 42),
    );
    writeFileSync(
      join(bin, "curl"),
      '#!/bin/bash\nif [[ "$*" = *"-X PUT"* ]]; then [[ "$*" = *"If-None-Match: *"* ]] || exit 22; [[ ! -e "$REMOTE" ]] || exit 22; while [[ "$1" != "--upload-file" ]]; do shift; done; cp "$2" "$REMOTE"; else cat "$REMOTE"; if [[ "$CORRUPT" = 1 ]]; then printf x; fi; fi\n',
      { mode: 0o755 },
    );
    const command = buildVerifiedArchiveCommand(
      workspace,
      join(dir, "upload.tar.gz"),
      "put",
      "get",
      20_000_000,
    );
    const env = {
      ...process.env,
      PATH: bin + ":" + process.env.PATH,
      REMOTE: remote,
    };
    const result = spawnSync("bash", ["-c", command], {
      env,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^\d+ [a-f0-9]{64}$/);
    const originalRemote = readFileSync(remote);
    expect(spawnSync("bash", ["-c", command], { env }).status).not.toBe(0);
    expect(readFileSync(remote)).toEqual(originalRemote);
    const sha = result.stdout.split(" ")[1]!;
    const same = buildVerifiedArchiveCommand(
      workspace,
      join(dir, "same.tar.gz"),
      "put",
      "get",
      20_000_000,
      sha,
    );
    const noRemote = { ...env, REMOTE: join(dir, "must-not-upload.tar.gz") };
    const dedup = spawnSync("bash", ["-c", same], {
      env: noRemote,
      encoding: "utf8",
    });
    expect(dedup.status).toBe(0);
    expect(dedup.stdout).toMatch(/^unchanged \d+ [a-f0-9]{64}$/);
    writeFileSync(join(workspace, ".hidden"), "changed fixture");
    const changed = spawnSync("bash", ["-c", same], {
      env: noRemote,
      encoding: "utf8",
    });
    expect(changed.status).toBe(0);
    expect(changed.stdout).not.toMatch(/^unchanged /);
    writeFileSync(join(workspace, ".hidden"), "secret fixture");

    expect(spawnSync("tar", ["-xzf", remote, "-C", restore]).status).toBe(0);
    expect(readFileSync(join(restore, ".hidden"), "utf8")).toBe(
      "secret fixture",
    );
    expect(readFileSync(join(restore, "node_modules", "important"))).toEqual(
      Buffer.alloc(2_000_000, 42),
    );
    expect(
      spawnSync("bash", ["-c", command], {
        env: { ...env, REMOTE: join(dir, "corrupt.tar.gz"), CORRUPT: "1" },
      }).status,
    ).not.toBe(0);
    expect(
      spawnSync(
        "bash",
        [
          "-c",
          buildVerifiedArchiveCommand(
            workspace,
            join(dir, "tiny.tar.gz"),
            "put",
            "get",
            1,
          ),
        ],
        { env },
      ).status,
    ).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
