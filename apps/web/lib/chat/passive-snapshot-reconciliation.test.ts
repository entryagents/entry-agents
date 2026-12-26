import { describe, expect, test, mock } from "bun:test";
import { reconcilePassiveSnapshot } from "./passive-snapshot-reconciliation";

describe("passive snapshot reconciliation", () => {
  test("only detaches stale local reader, merges snapshot, retains failure signal", async () => {
    const detachLocalStream = mock(async () => {});
    const mergeMessages = mock((_messages: string[]) => {});
    const onSettled = mock((_status?: string) => {});
    await reconcilePassiveSnapshot({
      snapshot: {
        isStreaming: false,
        status: "failed",
        messages: ["persisted"],
      },
      observedRun: "old",
      currentRun: () => "old",
      hasActiveSend: () => false,
      hasLocalStream: () => true,
      detachLocalStream,
      mergeMessages,
      onSettled,
    });
    expect(detachLocalStream).toHaveBeenCalledTimes(1);
    expect(mergeMessages).toHaveBeenCalledWith(["persisted"]);
    expect(onSettled).toHaveBeenCalledWith("failed");
  });
  test("does not detach or overwrite a newer send after a stale GET", async () => {
    const detachLocalStream = mock(async () => {});
    const mergeMessages = mock((_messages: string[]) => {});
    const onSettled = mock((_status?: string) => {});
    expect(
      await reconcilePassiveSnapshot({
        snapshot: {
          isStreaming: false,
          status: "completed",
          messages: ["old"],
        },
        observedRun: "old",
        currentRun: () => "new",
        hasActiveSend: () => true,
        hasLocalStream: () => true,
        detachLocalStream,
        mergeMessages,
        onSettled,
      }),
    ).toBe(false);
    expect(detachLocalStream).not.toHaveBeenCalled();
    expect(mergeMessages).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });
  test("idle chat does not even detach", async () => {
    const detachLocalStream = mock(async () => {});
    await reconcilePassiveSnapshot({
      snapshot: { isStreaming: false, status: "idle" },
      observedRun: null,
      currentRun: () => null,
      hasActiveSend: () => false,
      hasLocalStream: () => false,
      detachLocalStream,
      mergeMessages: () => {},
      onSettled: () => {},
    });
    expect(detachLocalStream).not.toHaveBeenCalled();
  });
});
