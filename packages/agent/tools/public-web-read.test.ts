import { expect, mock, test } from "bun:test";
import { pinnedPublicReadOptions } from "./public-web-read";
const options = { method: "GET", signal: new AbortController().signal };
test("public request options preserve TLS hostname, force fresh connection and pin one approved DNS answer without a second resolution", async () => {
  const resolver = mock(async () => [
    { address: "93.184.216.34" },
    { address: "93.184.216.35" },
  ]);
  const prepared = await pinnedPublicReadOptions(
    "https://fixture.example/path",
    {
      ...options,
      headers: {
        host: "untrusted.example",
        authorization: "Bearer synthetic",
        "accept-encoding": "gzip",
        "transfer-encoding": "chunked",
      },
    },
    resolver,
  );
  expect(prepared.parsed.hostname).toBe("fixture.example");
  expect(prepared.requestOptions).toMatchObject({
    agent: false,
    family: 4,
    autoSelectFamily: false,
  });
  expect(prepared.requestOptions.headers).toEqual({
    authorization: "Bearer synthetic",
    "accept-encoding": "identity",
  });
  const callback = mock(() => {});
  prepared.requestOptions.lookup!(
    "fixture.example",
    { family: 4, hints: 0 },
    callback,
  );
  expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
  prepared.requestOptions.lookup!(
    "fixture.example",
    { family: 4, hints: 0, all: true },
    callback,
  );
  expect(callback).toHaveBeenCalledWith(null, [
    { address: "93.184.216.34", family: 4 },
  ]);
  expect(resolver).toHaveBeenCalledTimes(1);
  prepared.requestOptions.lookup!(
    "different.example",
    { family: 4, hints: 0 },
    callback,
  );
  expect(callback).toHaveBeenCalledWith(expect.any(Error), "", 0);
});
test("unverified DNS or nonpublic destinations fail closed before creating a request", async () => {
  for (const records of [
    [],
    [{ address: "not-an-ip" }],
    [{ address: "127.0.0.1" }],
    [{ address: "93.184.216.34" }, { address: "127.0.0.1" }],
  ])
    await expect(
      pinnedPublicReadOptions(
        "https://fixture.example",
        options,
        async () => records,
      ),
    ).rejects.toThrow();
  await expect(
    pinnedPublicReadOptions("http://127.0.0.1", options),
  ).rejects.toThrow();
  await expect(
    pinnedPublicReadOptions("https://fixture.example", {
      ...options,
      method: "POST",
    }),
  ).rejects.toThrow();
});
