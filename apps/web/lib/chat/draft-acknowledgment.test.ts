import { describe, expect, test } from "bun:test";
import {
  acknowledgedReviewCommentIds,
  canClearAcknowledgedDraft,
} from "./draft-acknowledgment";
describe("pending composer and review drafts", () => {
  const draft = {
    input: "prompt",
    images: [{}],
    textAttachments: [{}],
    selectedSkills: [],
  };
  test("failed submission never clears the rich draft", () => {
    expect(canClearAcknowledgedDraft(false, draft, draft)).toBe(false);
  });
  test("successful receipt only clears unchanged draft, not newer input or attachments", () => {
    expect(canClearAcknowledgedDraft(true, draft, draft)).toBe(true);
    expect(
      canClearAcknowledgedDraft(true, draft, { ...draft, input: "new prompt" }),
    ).toBe(false);
    expect(
      canClearAcknowledgedDraft(true, draft, { ...draft, images: [{}, {}] }),
    ).toBe(false);
  });
  test("review comments survive failure and notes edited or added during send survive success", () => {
    const submitted = [
      { id: "a", text: "old" },
      { id: "b", text: "unchanged" },
    ];
    const current = [
      { id: "a", text: "new" },
      { id: "b", text: "unchanged" },
      { id: "c", text: "new note" },
    ];
    expect(acknowledgedReviewCommentIds(false, submitted, current)).toEqual([]);
    expect(acknowledgedReviewCommentIds(true, submitted, current)).toEqual([
      "b",
    ]);
  });
});
