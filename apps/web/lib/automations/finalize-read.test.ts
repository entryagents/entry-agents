import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { retryManagedRunLookup } from "./finalize-read";

const failure = (code: string) => Object.assign(new Error("fixture"), { code });

describe("initial managed-run lookup", () => {
  test("normal and missing lookups are not repeated", async () => {
    for (const result of [{ status: "running" }, undefined]) {
      let calls = 0;
      assert.equal(
        await retryManagedRunLookup(async () => {
          calls++;
          return result;
        }),
        result,
      );
      assert.equal(calls, 1);
    }
  });

  test("recognized wrapped connection errors retry once", async () => {
    for (const code of [
      "08003",
      "08006",
      "57P01",
      "CONNECTION_CLOSED",
      "CONNECT_TIMEOUT",
      "ECONNRESET",
      "EPIPE",
      "ETIMEDOUT",
    ]) {
      let calls = 0;
      const result = await retryManagedRunLookup(async () => {
        if (++calls === 1) throw new Error("wrapped", { cause: failure(code) });
        return { status: "cancelled" };
      });
      assert.equal(calls, 2);
      assert.equal(result.status, "cancelled");
    }
  });

  test("a second failure propagates without a third read", async () => {
    let calls = 0;
    const second = failure("08006");
    await assert.rejects(
      retryManagedRunLookup(async () => {
        if (++calls === 1) throw failure("ECONNRESET");
        throw second;
      }),
      (error) => error === second,
    );
    assert.equal(calls, 2);
  });

  test("authorization, cancellation and unknown errors are not retried", async () => {
    for (const error of [
      failure("42501"),
      failure("57014"),
      failure("23505"),
      failure("CONNECTION_DESTROYED"),
      Object.assign(failure("42501"), { cause: failure("ECONNRESET") }),
      new Error("unknown"),
      "not an error",
    ]) {
      let calls = 0;
      await assert.rejects(
        retryManagedRunLookup(async () => {
          calls++;
          throw error;
        }),
        (observed) => observed === error,
      );
      assert.equal(calls, 1);
    }
  });

  test("cyclic and deeply wrapped unknown errors are bounded", async () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    const deep = { cause: { cause: { cause: { cause: failure("08006") } } } };
    for (const error of [cyclic, deep]) {
      let calls = 0;
      await assert.rejects(
        retryManagedRunLookup(async () => {
          calls++;
          throw error;
        }),
        (observed) => observed === error,
      );
      assert.equal(calls, 1);
    }
  });
});
