import { describe, expect, it } from "bun:test";
import {
  parseVerificationResponse,
  RECHECK_DELAYS_MS,
  verifyWithBoundedRechecks,
  type VerificationResult,
} from "./payment-verification";

describe("payment verification", () => {
  it("does not mark payment complete until the credit ledger confirms", () => {
    expect(
      parseVerificationResponse(200, { status: "success", credited: false })
        .phase,
    ).toBe("pending");
    expect(parseVerificationResponse(200, { status: "completed" }).phase).toBe(
      "pending",
    );
    expect(
      parseVerificationResponse(200, {
        status: "success",
        credited: true,
        kind: "topup",
        amountCents: 500,
      }),
    ).toMatchObject({ phase: "success", amountCents: 500 });
  });
  it("distinguishes terminal outcomes, pending transfer and transient errors", () => {
    for (const status of [
      "expired",
      "cancelled",
      "failed",
      "incomplete",
      "refunded",
    ])
      expect(parseVerificationResponse(200, { status })).toEqual({
        phase: "failed",
        status,
      });
    expect(
      parseVerificationResponse(200, {
        status: "open",
        chargeStatus: "last_attempt_failed",
      }).phase,
    ).toBe("pending");
    expect(parseVerificationResponse(200, { status: "processing" }).phase).toBe(
      "pending",
    );
    expect(parseVerificationResponse(500, {})).toMatchObject({
      phase: "error",
      retryable: true,
    });
    expect(parseVerificationResponse(403, {})).toMatchObject({
      phase: "error",
      retryable: false,
    });
  });
  it("rechecks the same session up to a bounded number, never creates a checkout", async () => {
    let checks = 0;
    const delays: number[] = [];
    const observed: VerificationResult[] = [];
    await verifyWithBoundedRechecks({
      check: async () => {
        checks++;
        return { phase: "pending", status: "open" };
      },
      wait: async (ms) => {
        delays.push(ms);
      },
      publish: (result) => {
        observed.push(result);
      },
      signal: new AbortController().signal,
    });
    expect(checks).toBe(5);
    expect(delays).toEqual([...RECHECK_DELAYS_MS]);
    expect(observed.length).toBe(5);
  });
  it("stops after confirmed or terminal failed and cancellation prevents stale updates", async () => {
    for (const status of ["success", "expired"]) {
      let checks = 0;
      await verifyWithBoundedRechecks({
        check: async () =>
          parseVerificationResponse(
            200,
            ++checks === 1 ? { status: "open" } : { status, credited: true },
          ),
        wait: async () => {},
        publish: () => {},
        signal: new AbortController().signal,
      });
      expect(checks).toBe(2);
    }
    const controller = new AbortController();
    let published = false;
    await verifyWithBoundedRechecks({
      check: async () => {
        controller.abort();
        return { phase: "pending", status: "open" };
      },
      wait: async () => {},
      publish: () => {
        published = true;
      },
      signal: controller.signal,
    });
    expect(published).toBe(false);
  });
});
