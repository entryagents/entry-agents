import { expect, test } from "bun:test";
import {
  settleStreamMetadata,
  StreamMetadataUnconfirmedError,
} from "./stream-metadata-deadline";
import {
  classifyChatError,
  toFriendlyChatErrorText,
  STREAM_METADATA_UNCONFIRMED,
} from "./friendly-error";
import {
  isRecoverableStepError,
  isWorkflowStepAutoRecoverable,
} from "./recoverable-step-error";

test("settles already-ended stream metadata without changing its receipts", async () => {
  const receipt = { inputTokens: 4, outputTokens: 2 };
  const values = await settleStreamMetadata(
    () => [Promise.resolve(receipt), undefined, "stop"] as const,
    50,
  );
  expect(values).toEqual([receipt, undefined, "stop"]);
});

test("pending metadata is terminal unknown and late rejection is observed", async () => {
  let rejectLate!: (error: Error) => void;
  const later = new Promise<never>((_resolve, reject) => {
    rejectLate = reject;
  });
  await expect(
    settleStreamMetadata(() => [Promise.resolve("stop"), later] as const, 5),
  ).rejects.toBeInstanceOf(StreamMetadataUnconfirmedError);
  rejectLate(new Error("late metadata rejection"));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const serialized = { cause: { message: STREAM_METADATA_UNCONFIRMED } };
  expect(classifyChatError(serialized)).toBe("durable_step_lost");
  expect(isRecoverableStepError(serialized)).toBe(false);
  expect(isWorkflowStepAutoRecoverable(serialized)).toBe(false);
  expect(toFriendlyChatErrorText(serialized)).toBe(
    "The run was interrupted before its last step could be confirmed. Review saved progress before continuing.",
  );
});

test("ordinary provider metadata rejection preserves original error", async () => {
  const error = new Error("provider metadata rejected");
  await expect(
    settleStreamMetadata(() => [Promise.reject(error)] as const, 25),
  ).rejects.toBe(error);
});
