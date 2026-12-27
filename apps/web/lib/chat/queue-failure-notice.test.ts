import { expect, test } from "bun:test";
import {
  formatQueuedBlockNotice,
  SAVED_PROMPT_FAILURE_NOTICE,
} from "./queue-failure-notice";

test("saved transcript warning remains visible even when queue is empty", () => {
  expect(formatQueuedBlockNotice(SAVED_PROMPT_FAILURE_NOTICE, 0)).toBe(
    SAVED_PROMPT_FAILURE_NOTICE,
  );
  expect(formatQueuedBlockNotice("Paid plan required.", 2)).toBe(
    "Queued prompts saved. Paid plan required.",
  );
  expect(formatQueuedBlockNotice(null, 0)).toBeNull();
});
