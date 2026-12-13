import { describe, expect, test } from "bun:test";
import {
  buildWorkspaceTarCommand,
  getR2WorkspaceUploadLimits,
} from "./r2-workspace";

const MB = 1024 * 1024;

describe("per-plan R2 workspace upload limits", () => {
  test("returns generous tiered archive and single-file caps by plan", () => {
    expect(getR2WorkspaceUploadLimits("free")).toEqual({
      maxArchiveBytes: 250 * MB,
      maxSingleFileMb: 50,
      timeoutMs: 120_000,
    });
    expect(getR2WorkspaceUploadLimits("sprint_weekly")).toEqual({
      maxArchiveBytes: 500 * MB,
      maxSingleFileMb: 100,
      timeoutMs: 180_000,
    });
    expect(getR2WorkspaceUploadLimits("sprint_monthly")).toEqual({
      maxArchiveBytes: 500 * MB,
      maxSingleFileMb: 100,
      timeoutMs: 180_000,
    });
    expect(getR2WorkspaceUploadLimits("builder_weekly")).toEqual({
      maxArchiveBytes: 1024 * MB,
      maxSingleFileMb: 250,
      timeoutMs: 240_000,
    });
    expect(getR2WorkspaceUploadLimits("builder_monthly")).toEqual({
      maxArchiveBytes: 1024 * MB,
      maxSingleFileMb: 250,
      timeoutMs: 240_000,
    });
    expect(getR2WorkspaceUploadLimits("scale_weekly")).toEqual({
      maxArchiveBytes: 2048 * MB,
      maxSingleFileMb: 500,
      timeoutMs: 300_000,
    });
    expect(getR2WorkspaceUploadLimits("scale_monthly")).toEqual({
      maxArchiveBytes: 2048 * MB,
      maxSingleFileMb: 500,
      timeoutMs: 300_000,
    });
    expect(getR2WorkspaceUploadLimits(null)).toEqual({
      maxArchiveBytes: 250 * MB,
      maxSingleFileMb: 50,
      timeoutMs: 120_000,
    });
  });

  test("passes per-plan single-file limit into tar command", () => {
    const cmd = buildWorkspaceTarCommand(
      "/var/tmp/entry/workspace",
      "/tmp/a.tar.gz",
      250,
    );
    expect(cmd).toContain("-size +250M");
  });
});
