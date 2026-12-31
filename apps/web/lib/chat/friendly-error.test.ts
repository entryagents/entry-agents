import { describe, expect, test } from "bun:test";
import {
  classifyChatError,
  countRecentFailureRows,
  isFriendlyChatErrorText,
  toFriendlyChatErrorText,
} from "./friendly-error";

describe("isFriendlyChatErrorText", () => {
  test("matches an exact friendly error string", () => {
    expect(isFriendlyChatErrorText("The request was stopped.")).toBe(true);
  });

  test("matches with surrounding whitespace", () => {
    expect(
      isFriendlyChatErrorText(
        "  The AI provider is temporarily unavailable. Please try again in a moment.  ",
      ),
    ).toBe(true);
  });

  test("matches the unknown fallback friendly error string", () => {
    expect(
      isFriendlyChatErrorText(
        "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.",
      ),
    ).toBe(true);
  });

  test("does not match real assistant text", () => {
    expect(
      isFriendlyChatErrorText(
        "I've updated your config file and restarted the server.",
      ),
    ).toBe(false);
  });

  test("does not match empty or whitespace-only text", () => {
    expect(isFriendlyChatErrorText("")).toBe(false);
    expect(isFriendlyChatErrorText("   ")).toBe(false);
  });

  test("does not match text that merely mentions an error string later", () => {
    expect(
      isFriendlyChatErrorText(
        "Here's what happened: The request was stopped. But I retried and it worked.",
      ),
    ).toBe(false);
  });
});

describe("repeat-failure recovery hints", () => {
  test("keeps one-off errors concise and repeated unknown errors actionable", () => {
    const err = new Error("boom");
    expect(toFriendlyChatErrorText(err)).toBe(
      "Interrupted before finishing. Try again.",
    );
    const repeated = toFriendlyChatErrorText(err, true);
    expect(repeated).toBe(
      "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.",
    );
    expect(isFriendlyChatErrorText(repeated)).toBe(true);
    expect(toFriendlyChatErrorText(new Error(repeated))).toBe(repeated);
  });

  test("does not change billing or stop copy for repeated events", () => {
    for (const error of [
      new Error("operation aborted"),
      new Error("out of credits"),
      new Error("usage window is full"),
    ]) {
      expect(toFriendlyChatErrorText(error, true)).toBe(
        toFriendlyChatErrorText(error),
      );
    }
  });

  test("recognizes exact modern and historical notices, not assistant work sharing a prefix", () => {
    expect(isFriendlyChatErrorText("Stopped.")).toBe(true);
    expect(
      isFriendlyChatErrorText(
        "The AI provider is temporarily unavailable. Please try again in a moment. This looks like a repeating issue rather than a one-off, so retrying probably won't help -- try switching models, or let us know if it keeps happening.",
      ),
    ).toBe(true);
    expect(
      isFriendlyChatErrorText(
        "Stopped. I have saved your work and pushed the commit.",
      ),
    ).toBe(false);
  });
});

describe("classifyChatError", () => {
  test("a lost durable step is a failed run, not an intentional stop", () => {
    const raw =
      'Step "runAgentStep" exceeded max retries (0 retries): attempt 1 started and never recorded a result. The invocation running it likely crashed, ran out of memory, hit its timeout, or was stopped before it could record the result.';
    for (const error of [
      raw,
      new Error(raw),
      new Error("outer", { cause: new Error(raw) }),
    ]) {
      expect(classifyChatError(error)).toBe("durable_step_lost");
      const safeText = toFriendlyChatErrorText(error);
      expect(safeText).toBe(
        "The run was interrupted before its last step could be confirmed. Review saved progress before continuing.",
      );
      expect(isFriendlyChatErrorText(safeText)).toBe(true);
      expect(classifyChatError(safeText)).toBe("durable_step_lost");
      expect(classifyChatError(new Error(safeText))).toBe("durable_step_lost");
      expect(classifyChatError({ message: safeText })).toBe(
        "durable_step_lost",
      );
      expect(classifyChatError({ cause: { message: safeText } })).toBe(
        "durable_step_lost",
      );
      expect(toFriendlyChatErrorText(error, true)).toBe(safeText);
    }
    expect(classifyChatError(new Error("operation aborted"))).toBe("aborted");
    expect(toFriendlyChatErrorText(new Error("operation aborted"))).toBe(
      "Stopped.",
    );
  });
  test("Muse paid-only 404 is unavailable, not empty output; no raw provider slug is exposed", () => {
    const error = Object.assign(
      new Error(
        "This model is unavailable for free. The paid version is available now - use this slug instead: meta/muse-ember-1.1",
      ),
      { name: "AI_APICallError", statusCode: 404, isRetryable: false },
    );
    expect(classifyChatError(error)).toBe("model_unavailable");
    expect(toFriendlyChatErrorText(error)).toBe(
      "Model unavailable. Pick another model and resend.",
    );
  });
  test("classifies SDK no-output error from its name even with a generic message", () => {
    expect(
      classifyChatError(
        Object.assign(new Error("provider ended"), {
          name: "AI_NoOutputGeneratedError",
        }),
      ),
    ).toBe("no_output");
  });
  test("classifies AI_InvalidToolInputError as tool_failure even when message mentions type validation failed", () => {
    const err = new Error(
      'AI_InvalidToolInputError: Invalid input for tool sandbox: Type validation failed: Value: {"action":"ports"}.',
    );
    expect(classifyChatError(err)).toBe("tool_failure");
    expect(toFriendlyChatErrorText(err)).not.toContain("incomplete tool call");
  });

  test("classifies AI_NoSuchToolError as tool_failure", () => {
    const err = new Error(
      "AI_NoSuchToolError: Model tried to call unavailable tool foo.",
    );
    expect(classifyChatError(err)).toBe("tool_failure");
  });
});

describe("recent provider failure model scope", () => {
  const providerError =
    "Provider HTTP 502: All compatible upstream routes failed.";
  const row = (
    modelId: string | null,
    status = "failed",
    errorMessage = providerError,
  ) => ({
    modelId,
    status,
    errorMessage,
  });

  test("a newly selected model is not a repeat of another model", () => {
    const count = countRecentFailureRows(
      [row("gpt-6.3-astra")],
      "provider_unavailable",
      "gpt-6.2-sol",
    );
    expect(count).toBe(0);
    expect(toFriendlyChatErrorText(new Error(providerError), count > 0)).toBe(
      "Model temporarily unavailable. Try again.",
    );
  });

  test("same model is repeated despite an intervening other model failure", () => {
    const count = countRecentFailureRows(
      [row("gpt-6.3-astra"), row("gpt-6.2-sol")],
      "provider_unavailable",
      "gpt-6.2-sol",
    );
    expect(count).toBe(1);
    expect(toFriendlyChatErrorText(new Error(providerError), count > 0)).toBe(
      "Model repeatedly unavailable. Switch models or try again later.",
    );
  });

  test("missing effective model metadata never implies repetition", () => {
    for (const model of [null, undefined, ""]) {
      expect(
        countRecentFailureRows(
          [row("gpt-6.2-sol")],
          "provider_unavailable",
          model,
        ),
      ).toBe(0);
    }
    expect(
      countRecentFailureRows(
        [row(null)],
        "provider_unavailable",
        "gpt-6.2-sol",
      ),
    ).toBe(0);
  });

  test("completed barrier and aborted rows are preserved", () => {
    expect(
      countRecentFailureRows(
        [
          row("gpt-6.2-sol", "aborted"),
          row("other", "completed"),
          row("gpt-6.2-sol"),
        ],
        "provider_unavailable",
        "gpt-6.2-sol",
      ),
    ).toBe(0);
  });

  test("billing, permanent model and unknown categories remain chat scoped", () => {
    for (const error of [
      "out of credits",
      "Provider HTTP 404: model not found",
      "boom",
    ]) {
      const category = classifyChatError(error);
      expect(
        countRecentFailureRows(
          [row("different", "failed", error)],
          category,
          "gpt-6.2-sol",
        ),
      ).toBe(1);
    }
  });
});
