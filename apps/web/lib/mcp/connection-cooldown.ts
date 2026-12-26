/** Use durable per-server connection observations across serverless workers.
 * Stdio reachability is sandbox-specific; do not globally suppress those.
 */
export const MCP_REMOTE_FAILURE_COOLDOWN_MS = 2 * 60 * 1000;

export function shouldAttemptMcpConnection(
  server: {
    transport: "http" | "sse" | "stdio";
    lastConnectionError: string | null;
    lastConnectionCheckedAt: Date | null;
    updatedAt: Date;
  },
  nowMs = Date.now(),
): boolean {
  if (
    server.transport === "stdio" ||
    !server.lastConnectionError ||
    !server.lastConnectionCheckedAt
  ) {
    return true;
  }
  const checkedAtMs = server.lastConnectionCheckedAt.getTime();
  // A config change or corrupt/stale timestamp must never leave a server
  // suppressed indefinitely. Explicit manual Test uses a separate lookup.
  if (
    !Number.isFinite(checkedAtMs) ||
    server.updatedAt.getTime() > checkedAtMs ||
    checkedAtMs > nowMs
  )
    return true;
  return nowMs - checkedAtMs >= MCP_REMOTE_FAILURE_COOLDOWN_MS;
}

/** Record a metadata refresh once per first step, and clear failures after
 * a later successful retry, without writing a healthy row on every step.
 */
export function shouldRecordMcpConnectionSuccess(
  stepNumber: number,
  lastConnectionError: string | null,
): boolean {
  return stepNumber === 1 || Boolean(lastConnectionError);
}
