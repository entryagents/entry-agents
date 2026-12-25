import type { DevServerLaunchResponse } from "@/app/api/sessions/[sessionId]/dev-server/route";

export type ObservedDevServerStatus =
  | { status: "idle" }
  | { status: "ready"; info: DevServerLaunchResponse }
  | { status: "error"; message: string };

/** A confirmed negative is idle; unreachable/malformed is unknown, not ready. */
export function interpretDevServerStatus(
  body: unknown,
): ObservedDevServerStatus {
  if (!body || typeof body !== "object" || !("running" in body)) {
    return {
      status: "error",
      message: "Dev server status unavailable. Check again.",
    };
  }
  if (body.running === false) return { status: "idle" };
  if (
    body.running === true &&
    "packagePath" in body &&
    typeof body.packagePath === "string" &&
    "port" in body &&
    typeof body.port === "number" &&
    Number.isFinite(body.port) &&
    "url" in body &&
    typeof body.url === "string" &&
    body.url.trim()
  ) {
    const raw = body.url.trim();
    return {
      status: "ready",
      info: {
        packagePath: body.packagePath,
        port: body.port,
        url: /^https?:\/\//i.test(raw) ? raw : `https://${raw}`,
      },
    };
  }
  return {
    status: "error",
    message: "Dev server status unavailable. Check again.",
  };
}
