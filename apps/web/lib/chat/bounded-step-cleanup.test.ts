import { expect, test } from "bun:test";
import { settleBestEffortWithin } from "./bounded-step-cleanup";

test("a hanging remote transport cannot delay returning the settled model step", async () => {
  let started = false;
  await settleBestEffortWithin(() => {
    started = true;
    return new Promise(() => {});
  }, 5);
  expect(started).toBe(true);
});

test("a late rejection or synchronous shutdown error is contained", async () => {
  await settleBestEffortWithin(async () => {
    throw new Error("close failed");
  }, 5);
  await settleBestEffortWithin(() => {
    throw new Error("close failed before promise");
  }, 5);
});
