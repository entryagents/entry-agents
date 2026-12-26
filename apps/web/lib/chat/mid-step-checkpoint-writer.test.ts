import { describe, expect, test } from "bun:test";
import { createMidStepCheckpointWriter } from "./mid-step-checkpoint-writer";

describe("createMidStepCheckpointWriter", () => {
  test("drains slow old snapshot before final persist and flushes current pending state", async () => {
    let current = "first";
    let release!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writes: string[] = [];
    const writer = createMidStepCheckpointWriter({
      snapshot: () => current,
      persist: async (snapshot) => {
        if (snapshot === "first") await firstWrite;
        writes.push(snapshot);
      },
    });
    writer.schedule();
    current = "last tool output";
    writer.schedule(true);
    const closed = writer.close();
    await Promise.resolve();
    expect(writes).toEqual([]);
    release();
    await closed;
    writes.push("authoritative final");
    writer.schedule(true);
    await writer.close();
    expect(writes).toEqual([
      "first",
      "last tool output",
      "authoritative final",
    ]);
  });

  test("closes throttled timer and flushes text tail immediately", async () => {
    let current = "one";
    const writes: string[] = [];
    const writer = createMidStepCheckpointWriter({
      snapshot: () => current,
      persist: async (snapshot) => {
        writes.push(snapshot);
      },
      intervalMs: 60_000,
    });
    writer.schedule();
    await Promise.resolve();
    await Promise.resolve();
    current = "two";
    writer.schedule();
    await writer.close();
    expect(writes).toEqual(["one", "two"]);
  });

  test("failed midstream write does not block the final durable persist", async () => {
    let called = 0;
    const writer = createMidStepCheckpointWriter({
      snapshot: () => "partial",
      persist: async () => {
        called++;
        throw new Error("DB down");
      },
    });
    writer.schedule(true);
    await writer.close();
    expect(called).toBe(1);
  });
});
