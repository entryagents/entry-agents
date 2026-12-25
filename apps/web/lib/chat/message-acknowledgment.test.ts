import { describe, expect, test } from "bun:test";
import {
  acknowledgeUserMessage,
  sendUntilAcknowledged,
} from "./message-acknowledgment";
describe("exact prompt acceptance", () => {
  test("resolves before a long-running model stream finishes", async () => {
    let finish!: () => void;
    const execution = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const receipt = sendUntilAcknowledged(
      "message-1",
      () => execution,
      async () => false,
    );
    await Promise.resolve();
    acknowledgeUserMessage("message-1");
    expect(await receipt).toBe(true);
    finish();
  });
  test("another message receipt cannot acknowledge a failed submission", async () => {
    const receipt = sendUntilAcknowledged(
      "message-2",
      async () => {
        acknowledgeUserMessage("older");
        throw new Error("Network down");
      },
      async () => false,
    );
    expect(await receipt).toBe(false);
  });
  test("exact persisted row recovers a lost response", async () => {
    expect(
      await sendUntilAcknowledged(
        "message-3",
        async () => {
          throw new Error("Lost response");
        },
        async () => true,
      ),
    ).toBe(true);
  });
});
