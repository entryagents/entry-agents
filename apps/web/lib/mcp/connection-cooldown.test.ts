import { describe, expect, test } from "bun:test";
import {
  MCP_REMOTE_FAILURE_COOLDOWN_MS,
  shouldAttemptMcpConnection,
  shouldRecordMcpConnectionSuccess,
} from "./connection-cooldown";

describe("remote MCP retry cooldown", () => {
  const time = Date.parse("2026-12-26T00:00:00Z");
  const server = {
    transport: "http" as const,
    lastConnectionError: "Connection failed",
    lastConnectionCheckedAt: new Date(time),
    updatedAt: new Date(time - 1000),
  };
  test("suppresses repeated failures across chat steps until bounded elapsed time", () => {
    expect(shouldAttemptMcpConnection(server, time)).toBe(false);
    expect(
      shouldAttemptMcpConnection(
        server,
        time + MCP_REMOTE_FAILURE_COOLDOWN_MS - 1,
      ),
    ).toBe(false);
    expect(
      shouldAttemptMcpConnection(server, time + MCP_REMOTE_FAILURE_COOLDOWN_MS),
    ).toBe(true);
  });
  test("healthy servers, edited configs, future observations and stdio are not suppressed", () => {
    expect(
      shouldAttemptMcpConnection(
        { ...server, lastConnectionError: null },
        time,
      ),
    ).toBe(true);
    expect(
      shouldAttemptMcpConnection(
        { ...server, updatedAt: new Date(time + 1) },
        time + 1,
      ),
    ).toBe(true);
    expect(
      shouldAttemptMcpConnection(
        { ...server, lastConnectionCheckedAt: new Date(time + 1) },
        time,
      ),
    ).toBe(true);
    expect(
      shouldAttemptMcpConnection({ ...server, transport: "stdio" }, time),
    ).toBe(true);
    expect(
      shouldAttemptMcpConnection({ ...server, transport: "sse" }, time),
    ).toBe(false);
  });
  test("successful recovery clears recorded failure even on a later step", () => {
    expect(shouldRecordMcpConnectionSuccess(1, null)).toBe(true);
    expect(shouldRecordMcpConnectionSuccess(2, null)).toBe(false);
    expect(shouldRecordMcpConnectionSuccess(5, "last failure")).toBe(true);
  });
});
