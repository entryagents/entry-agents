import { describe, expect, test } from "bun:test";
import { applyQueueMutation, type QueuedPrompt } from "./queue-mutations";
const item = (id: string, text = id): QueuedPrompt => ({
  id,
  text,
  payload: { text },
  createdAt: "2026-01-01",
});
describe("queue compare-and-set mutations", () => {
  test("stale reorder cannot resurrect an already dequeued item", () => {
    const current = [item("b")];
    expect(
      applyQueueMutation(
        current,
        { op: "reorder", expectedIds: ["a", "b"], orderedIds: ["b", "a"] },
        false,
      ),
    ).toEqual(expect.objectContaining({ ok: false, queued: current }));
  });
  test("stale reorder cannot remove a newly enqueued item", () => {
    const current = [item("a"), item("b"), item("c")];
    expect(
      applyQueueMutation(
        current,
        { op: "reorder", expectedIds: ["a", "b"], orderedIds: ["b", "a"] },
        false,
      ),
    ).toEqual(expect.objectContaining({ ok: false, queued: current }));
  });
  test("per-ID edit preserves concurrent items and rich attachments", () => {
    const a = {
      ...item("a"),
      payload: {
        parts: [
          { type: "text", text: "a" },
          { type: "file", url: "x" },
        ],
      },
    };
    const current = [a, item("b")];
    expect(
      applyQueueMutation(
        current,
        { op: "edit", id: "a", expectedText: "a", text: "edited" },
        false,
      ),
    ).toEqual({
      ok: true,
      queued: [
        {
          ...a,
          text: "edited",
          payload: {
            parts: [
              { type: "text", text: "edited" },
              { type: "file", url: "x" },
            ],
          },
        },
        item("b"),
      ],
    });
  });
  test("steer removes plain prompt only once, requires active run, never drops attachments", () => {
    const current = [item("a"), item("b")];
    const mutation = { op: "steer" as const, id: "a", expectedText: "a" };
    expect(applyQueueMutation(current, mutation, false).ok).toBe(false);
    expect(applyQueueMutation(current, mutation, true)).toEqual({
      ok: true,
      queued: [item("b")],
      steeringText: "a",
    });
    expect(applyQueueMutation([item("b")], mutation, true).ok).toBe(false);
    expect(
      applyQueueMutation(
        [{ ...item("a"), payload: { text: "a", files: [{ url: "x" }] } }],
        mutation,
        true,
      ).ok,
    ).toBe(false);
  });
});
