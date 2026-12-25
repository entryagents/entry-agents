import { expect, test } from "bun:test";
import { interpretDevServerStatus } from "./dev-server-status";

test("confirmed stopped status drops readiness and URL", () => {
  expect(
    interpretDevServerStatus({
      running: false,
      packagePath: "root",
      port: 3000,
      url: null,
    }),
  ).toEqual({ status: "idle" });
});
test("complete running state is ready", () => {
  expect(
    interpretDevServerStatus({
      running: true,
      packagePath: "root",
      port: 3000,
      url: "example.com",
    }),
  ).toEqual({
    status: "ready",
    info: { packagePath: "root", port: 3000, url: "https://example.com" },
  });
});
test("malformed or partial running and unavailable state never look ready", () => {
  for (const response of [
    null,
    {},
    { error: "busy" },
    { running: true, packagePath: "root", port: 3000, url: null },
  ]) {
    expect(interpretDevServerStatus(response).status).toBe("error");
  }
});
