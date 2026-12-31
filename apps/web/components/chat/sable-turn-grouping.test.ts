import { describe, expect, test } from "bun:test";
import type { WebAgentUIMessage } from "@/app/types";
import {
  createSyntheticTerminalTextReceipt,
  syntheticTerminalTextPart,
} from "@/lib/chat/synthetic-terminal-text";
import { isLeadIn, leadTitle } from "./lead-in";
import {
  buildAssistantTurnFlow,
  resolveTurnStopNotice,
  formatExploreRunLabel,
  summarizeTurnWork,
} from "./sable-turn-grouping";

function makeMessage(parts: WebAgentUIMessage["parts"]): WebAgentUIMessage {
  return {
    id: "m1",
    role: "assistant",
    parts,
  };
}

function toolPart(
  type: string,
  toolCallId: string,
  state: string,
  input: Record<string, unknown>,
  output?: unknown,
): WebAgentUIMessage["parts"][number] {
  return {
    type,
    toolCallId,
    state,
    input,
    ...(output !== undefined ? { output } : {}),
  } as unknown as WebAgentUIMessage["parts"][number];
}

describe("Sable 1:1 lead-in detection & title extraction", () => {
  test("detects announcements, moves, and nods while rejecting findings", () => {
    expect(isLeadIn("Let me read the handler.", false)).toBe(true);
    expect(isLeadIn("Now the CSS.", false)).toBe(true);
    expect(isLeadIn("Committed.", false)).toBe(true);
    expect(isLeadIn("The guard returns 403. Let me fix it.", false)).toBe(
      false,
    );
    expect(
      isLeadIn("I'll rerun CI, but the migration already failed.", false),
    ).toBe(false);
    expect(leadTitle("Now let me run the tests.")).toBe("Run the tests");
    expect(leadTitle("Committed.")).toBe("");
  });
});

describe("Sable 1:1 tool-call grouping & checkpoint flow", () => {
  test("marks reasoning-only turn as thoughtOnly with 0 steps", () => {
    const summary = summarizeTurnWork(
      makeMessage([
        { type: "reasoning", text: "Thinking through the plan", state: "done" },
        { type: "text", text: "Here is the answer." },
      ]),
    );

    expect(summary.hasCollapsible).toBe(true);
    expect(summary.stepCount).toBe(0);
    expect(summary.thoughtOnly).toBe(true);
    expect(summary.changes).toEqual({ files: 0, add: 0, del: 0 });
  });

  test("excludes todo_write from step count, deduplicates it to first slot with latest state, and aggregates file changes", () => {
    const msg = makeMessage([
      toolPart("tool-todo_write", "todo-1", "output-available", {
        todos: [{ content: "step 1", status: "in_progress" }],
      }),
      toolPart("tool-read", "t1", "output-available", {
        filePath: "src/app.ts",
      }),
      toolPart("tool-todo_write", "todo-2", "output-available", {
        todos: [{ content: "step 1", status: "completed" }],
      }),
      toolPart("tool-write", "t2", "output-available", {
        filePath: "src/new.ts",
        content: "a\nb\nc",
      }),
      toolPart("tool-edit", "t3", "input-available", {
        filePath: "src/app.ts",
        oldString: "x\ny\nz",
        newString: "x",
      }),
    ]);

    const summary = summarizeTurnWork(msg);
    expect(summary.stepCount).toBe(3); // read + write + edit (todos excluded)
    expect(summary.thoughtOnly).toBe(false);
    expect(summary.changes).toEqual({ files: 1, add: 3, del: 0 });
    expect(summary.liveLabel).toBe("Editing app.ts");

    const turnFlow = buildAssistantTurnFlow(msg, false);
    expect(turnFlow.changedFileDetails).toEqual([
      { path: "src/new.ts", added: 3, removed: 0 },
    ]);
    // The exact same edit counts only once the tool has actually completed.
    const completed = makeMessage(
      msg.parts.map((part) =>
        part.type === "tool-edit"
          ? ({
              ...part,
              state: "output-available",
              output: { success: true },
            } as unknown as WebAgentUIMessage["parts"][number])
          : part,
      ),
    );
    expect(buildAssistantTurnFlow(completed, false).changedFileDetails).toEqual(
      [
        { path: "src/new.ts", added: 3, removed: 0 },
        { path: "src/app.ts", added: 0, removed: 2 },
      ],
    );
    const stepsChunk = turnFlow.flow[0];
    expect(stepsChunk?.kind).toBe("steps");
    if (stepsChunk?.kind === "steps") {
      const todoRows = stepsChunk.rows.filter(
        (r) => r.kind === "item" && r.item.kind === "tool" && r.item.isTodo,
      );
      expect(todoRows).toHaveLength(1);
      // Kept at first todo position (index 0) but showing latest todo part (todo-2)
      expect(stepsChunk.rows[0]?.kind).toBe("item");
      if (stepsChunk.rows[0]?.kind === "item") {
        expect(stepsChunk.rows[0].key).toBe("tool:todo-1");
        if (stepsChunk.rows[0].item.kind === "tool") {
          expect(stepsChunk.rows[0].item.part.toolCallId).toBe("todo-2");
        }
      }
    }
  });

  test("groups consecutive look-only explore tools into ExploreRun and breaks out errored tools", () => {
    expect(formatExploreRunLabel(6, 0, 0)).toBe("Read 6 files");
    expect(formatExploreRunLabel(0, 3, 0)).toBe("Searched 3 times");
    expect(formatExploreRunLabel(0, 0, 2)).toBe("Fetched 2 pages");
    expect(formatExploreRunLabel(4, 2, 0)).toBe("Explored 4 files, 2 searches");
    expect(formatExploreRunLabel(2, 1, 1)).toBe(
      "Explored 2 files, 1 search, 1 page",
    );

    const msg = makeMessage([
      toolPart("tool-read", "r1", "output-available", { filePath: "a.ts" }),
      toolPart("tool-read", "r2", "output-available", { filePath: "b.ts" }),
      toolPart("tool-grep", "g1", "output-available", { pattern: "foo" }),
      toolPart(
        "tool-read",
        "r3-err",
        "output-available",
        { filePath: "missing.ts" },
        { success: false, error: "ENOENT" },
      ),
      toolPart("tool-glob", "gl1", "output-available", { pattern: "*.ts" }),
      toolPart("tool-web_fetch", "f1", "output-available", {
        url: "https://example.com",
      }),
    ]);

    const turnFlow = buildAssistantTurnFlow(msg, false);
    const stepsChunk = turnFlow.flow[0];
    expect(stepsChunk?.kind).toBe("steps");
    if (stepsChunk?.kind === "steps") {
      expect(stepsChunk.rows).toHaveLength(3);
      expect(stepsChunk.rows[0]?.kind).toBe("explore-run");
      if (stepsChunk.rows[0]?.kind === "explore-run") {
        expect(stepsChunk.rows[0].items.map((i) => i.part.toolCallId)).toEqual([
          "r1",
          "r2",
          "g1",
        ]);
      }
      // Errored read broke out as its own visible row
      expect(stepsChunk.rows[1]?.kind).toBe("item");
      expect(stepsChunk.rows[2]?.kind).toBe("explore-run");
      if (stepsChunk.rows[2]?.kind === "explore-run") {
        expect(stepsChunk.rows[2].items.map((i) => i.part.toolCallId)).toEqual([
          "gl1",
          "f1",
        ]);
      }
    }
  });

  test("splits multi-checkpoint turns on substantive notes, folds lead-ins into steps, and keeps trailing nods as quiet tail", () => {
    const msg = makeMessage([
      { type: "text", text: "Let me inspect the route first." },
      toolPart("tool-read", "r1", "output-available", {
        filePath: "route.ts",
      }),
      {
        type: "text",
        text: "The handler skips validation when the header is missing.",
      },
      toolPart("tool-edit", "e1", "output-available", {
        filePath: "route.ts",
        oldString: "a",
        newString: "b",
      }),
      {
        type: "text",
        text: "Added strict header validation and verified all unit tests pass.",
      },
      { type: "text", text: "Committed." },
    ]);

    const settled = buildAssistantTurnFlow(msg, false);
    expect(settled.runCount).toBe(2);
    expect(settled.multi).toBe(true);
    expect(settled.totalSteps).toBe(2);
    expect(settled.flow.map((c) => c.kind)).toEqual([
      "steps",
      "text",
      "steps",
      "text",
      "text",
    ]);

    // First text ("The handler skips...") is an intermediate note that folds when settled
    const midNote = settled.flow[1];
    expect(midNote?.kind === "text" && midNote.isNote).toBe(true);
    // Substantive final report is the answer
    const answer = settled.flow[3];
    expect(answer?.kind === "text" && answer.isAnswer && !answer.isNote).toBe(
      true,
    );
    // Trailing "Committed." is kept as a quiet tail nod
    const tailNod = settled.flow[4];
    expect(tailNod?.kind === "text" && tailNod.isTail && !tailNod.isNote).toBe(
      true,
    );
  });

  test("uses current lead-in title while steps run, counts concurrent sub-agents, and goes quiet while streaming prose", () => {
    const withLead = buildAssistantTurnFlow(
      makeMessage([
        { type: "text", text: "Now let me run the test suite.", state: "done" },
        toolPart("tool-bash", "b1", "input-available", { command: "bun test" }),
      ]),
      true,
    );
    expect(withLead.live.title).toBe("Run the test suite");
    expect(withLead.live.quiet).toBe(false);

    const multiSubagents = buildAssistantTurnFlow(
      makeMessage([
        toolPart("tool-task", "s1", "input-available", { task: "Explore UI" }),
        toolPart("tool-task", "s2", "input-available", { task: "Check API" }),
      ]),
      true,
    );
    expect(multiSubagents.live.title).toBe("Running 2 sub-agents");

    const writingProse = buildAssistantTurnFlow(
      makeMessage([
        toolPart("tool-read", "r1", "output-available", { filePath: "a.ts" }),
        {
          type: "text",
          text: "Here is a full explanation of what caused the regression.",
          state: "streaming",
        },
      ]),
      true,
    );
    expect(writingProse.live.quiet).toBe(true);
  });
});

describe("shared stop-notice presentation", () => {
  test("error-only server text renders only in metadata stop card, preserving original message", () => {
    const text = "Could not create the workspace.";
    const receipt = createSyntheticTerminalTextReceipt(
      "fixture",
      "setup-error",
      text,
    );
    const part = syntheticTerminalTextPart(receipt);
    const message = {
      ...makeMessage([part]),
      metadata: { turnError: text, syntheticTerminalText: receipt },
    };
    const result = buildAssistantTurnFlow(message, false);
    expect(result.flow.filter((chunk) => chunk.kind === "text")).toHaveLength(
      0,
    );
    expect(resolveTurnStopNotice(message.metadata, false)).toEqual({
      text,
      isHardError: true,
    });
    expect(message.parts).toEqual([part]);
  });
  test("ambiguous multi-part history preserves all text, tool output and original indices", () => {
    const error = "Workspace failed.";
    const message = {
      ...makeMessage([
        { type: "text", text: "Here is the completed change." },
        { type: "text", text: error },
        toolPart(
          "tool-read",
          "read-1",
          "output-available",
          { filePath: "app.ts" },
          { ok: true },
        ),
      ]),
      metadata: { turnError: error },
    };
    const result = buildAssistantTurnFlow(message, false);
    const prose = result.flow.filter((chunk) => chunk.kind === "text");
    expect(prose).toHaveLength(2);
    expect(prose[0]).toMatchObject({
      partIndex: 0,
      part: { text: "Here is the completed change." },
    });
    expect(result.totalSteps).toBe(1);
    expect(prose[1]).toMatchObject({ partIndex: 1, part: { text: error } });
    expect(message.parts).toHaveLength(3);
  });
  test.each([
    [
      "This turn reached its step limit before finishing. Saved progress is available; send a follow-up to continue.",
      "Step limit reached",
      false,
    ],
    [
      "The model request was interrupted before finishing. Send your next message or switch models if the issue persists.",
      "Model request interrupted",
      true,
    ],
    [
      "The run was interrupted before its last step could be confirmed. Review saved progress before continuing.",
      "The run was interrupted before its last step could be confirmed. Review saved progress before continuing.",
      true,
    ],
  ] as const)(
    "canonical tool-only terminal text is displayed once without losing original work: %s",
    (error, title, isHardError) => {
      const tool = toolPart(
        "tool-read",
        "saved-read",
        "output-available",
        { filePath: "app.ts" },
        { ok: true },
      );
      const reasoning = {
        type: "reasoning" as const,
        text: "Saved reasoning",
        state: "done" as const,
      };
      const receipt = createSyntheticTerminalTextReceipt(
        "fixture",
        "setup-error",
        error,
      );
      const parts: WebAgentUIMessage["parts"] = [
        reasoning,
        tool,
        { type: "text", text: "  " },
        syntheticTerminalTextPart(receipt),
      ];
      const message = {
        ...makeMessage(parts),
        metadata: { turnError: error, syntheticTerminalText: receipt },
      };
      expect(
        resolveTurnStopNotice(message.metadata, false, message.parts),
      ).toMatchObject({ text: title, isHardError, syntheticPartIndex: 3 });
      const flow = buildAssistantTurnFlow(message, false);
      expect(flow.flow.filter((chunk) => chunk.kind === "text")).toHaveLength(
        0,
      );
      expect(flow.totalSteps).toBe(1);
      expect(message.parts).toEqual(parts);
      expect(message.parts[1]).toBe(tool);
      expect(
        buildAssistantTurnFlow(message, true).flow.some(
          (chunk) => chunk.kind === "text",
        ),
      ).toBe(true);
      expect(
        resolveTurnStopNotice(message.metadata, true, message.parts),
      ).toBeNull();
      // This could be real assistant work with matching wording. Keep it.
      for (const ambiguous of [
        [
          { type: "text" as const, text: "Prior answer" },
          tool,
          { type: "text" as const, text: error },
        ],
        [{ type: "text" as const, text: error }, tool],
        [tool, { type: "text" as const, text: error }],
        [
          tool,
          { type: "text" as const, text: error },
          { type: "text" as const, text: error },
        ],
      ]) {
        const prior = { ...message, parts: ambiguous };
        expect(
          resolveTurnStopNotice(prior.metadata, false, prior.parts)
            ?.syntheticPartIndex,
        ).toBeUndefined();
        expect(
          buildAssistantTurnFlow(prior, false).flow.some(
            (chunk) => chunk.kind === "text",
          ),
        ).toBe(true);
      }
    },
  );
  test("an arbitrary matching tail is not a proven canonical server notice", () => {
    const text = "Not a known error";
    const message = {
      ...makeMessage([
        toolPart("tool-read", "opaque-1", "output-available", {
          filePath: "a",
        }),
        { type: "text", text },
      ]),
      metadata: { turnError: text },
    };
    expect(
      resolveTurnStopNotice(message.metadata, false, message.parts)
        ?.syntheticPartIndex,
    ).toBeUndefined();
    expect(
      buildAssistantTurnFlow(message, false).flow.some(
        (chunk) => chunk.kind === "text",
      ),
    ).toBe(true);
  });
  test("typed empty setup notices appear once without losing prior real work", () => {
    const source =
      "You've hit your 5-hour usage limit. Wait for the window to reset, upgrade your plan, or add $5 Extra Credits to keep going immediately.";
    const receipt = createSyntheticTerminalTextReceipt(
      "fixture",
      "setup-blocked",
      source,
    );
    const message = {
      ...makeMessage([syntheticTerminalTextPart(receipt)]),
      metadata: {
        turnErrorCode: "PLAN_WINDOW_LIMIT_REACHED" as const,
        syntheticTerminalText: receipt,
      },
    };
    const notice = resolveTurnStopNotice(
      message.metadata,
      false,
      message.parts,
    );
    expect(notice).toMatchObject({
      text: "5-hour limit reached",
      isHardError: false,
      action: "usage",
      syntheticPartIndex: 0,
    });
    expect(
      buildAssistantTurnFlow(message, false).flow.filter(
        (chunk) => chunk.kind === "text",
      ),
    ).toHaveLength(0);
    const legacy = {
      ...message,
      parts: [{ type: "text" as const, text: source }],
      metadata: { turnErrorCode: "PLAN_WINDOW_LIMIT_REACHED" as const },
    };
    expect(
      buildAssistantTurnFlow(legacy, false).flow.some(
        (chunk) => chunk.kind === "text",
      ),
    ).toBe(true);
    const retained = {
      ...makeMessage([
        { type: "text", text: "Completed the first change." },
        toolPart(
          "tool-read",
          "read-1",
          "output-available",
          { filePath: "app.ts" },
          { ok: true },
        ),
      ]),
      metadata: {
        turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED" as const,
        turnError: "Existing allocation needs verification.",
      },
    };
    expect(
      resolveTurnStopNotice(retained.metadata, false, retained.parts),
    ).toMatchObject({
      text: "Workspace needs verification",
      isHardError: false,
      detail: "Verify the existing workspace before continuing.",
    });
    expect(
      buildAssistantTurnFlow(retained, false).flow.filter(
        (chunk) => chunk.kind === "text",
      ),
    ).toHaveLength(1);
    expect(buildAssistantTurnFlow(retained, false).totalSteps).toBe(1);
    expect(retained.parts).toHaveLength(2);
    expect(
      resolveTurnStopNotice(retained.metadata, true, retained.parts),
    ).toBeNull();
  });

  test("typed metadata-only stop preserves a prior answer identical to the notice", () => {
    const source =
      "Cloud workspace capacity is currently unavailable. This workspace operation did not start. Retry after another workspace finishes or your requested workspace is ready. Existing workspaces and completed chat output are retained.";
    const message = {
      ...makeMessage([
        { type: "text", text: source },
        toolPart(
          "tool-read",
          "read-after",
          "output-available",
          { filePath: "app.ts" },
          { ok: true },
        ),
        { type: "text", text: "The previous result is still useful." },
      ]),
      metadata: {
        turnErrorCode: "SANDBOX_CAPACITY_UNAVAILABLE" as const,
        turnError: source,
      },
    };
    const notice = resolveTurnStopNotice(
      message.metadata,
      false,
      message.parts,
    );
    expect(notice).toMatchObject({
      text: "Workspace capacity unavailable",
      detail: "Send a follow-up when capacity is available.",
      isHardError: false,
    });
    expect(notice?.syntheticPartIndex).toBeUndefined();
    const result = buildAssistantTurnFlow(message, false);
    expect(result.flow.filter((chunk) => chunk.kind === "text")).toHaveLength(
      2,
    );
    expect(result.totalSteps).toBe(1);
    expect(message.parts).toHaveLength(3);
  });

  test("known recovery states distinguish a live start, unknown status and support-required recovery", () => {
    for (const [turnError, text, detail] of [
      [
        "Workspace did not finish starting. Existing setup is retained; retry once it is ready.",
        "Workspace still starting",
        "Retry once it is ready.",
      ],
      [
        "Workspace setup status could not be verified. No replacement workspace was started. Retry shortly.",
        "Workspace status unverified",
        "No replacement started. Retry shortly.",
      ],
      [
        "Earlier workspace setup ended. Its reference is retained because recovery could not be verified. No replacement workspace was started. Contact support for recovery.",
        "Workspace setup needs recovery",
        "Previous setup ended; no replacement was started.",
      ],
      [
        "Retained legacy workspace requires verified recovery. Contact support to recover an existing verified workspace backup; no replacement VM was created and the original workspace reference was retained.",
        "Previous workspace needs recovery",
        "Old provider retired. File recovery is unverified.",
      ],
    ]) {
      expect(
        resolveTurnStopNotice(
          { turnErrorCode: "WORKSPACE_RECOVERY_REQUIRED", turnError },
          false,
        ),
      ).toMatchObject({ text, detail, isHardError: false });
    }
  });
  test("preserves a custom admin capacity reason and parses only the exact daily allowance copy", () => {
    const standard = resolveTurnStopNotice(
      {
        turnErrorCode: "FREE_TIER_TEMPORARILY_DISABLED",
        turnError:
          "We're at capacity right now -- please check back in a little while.",
      },
      false,
    );
    expect(standard).toEqual({
      text: "Free access temporarily unavailable",
      isHardError: false,
    });
    const reason = "Scheduled maintenance until 18:00 UTC.";
    const custom = resolveTurnStopNotice(
      { turnErrorCode: "FREE_TIER_TEMPORARILY_DISABLED", turnError: reason },
      false,
    );
    expect(custom).toEqual({
      text: "Free access temporarily unavailable",
      detail: reason,
      isHardError: false,
    });
    expect(
      resolveTurnStopNotice(
        {
          turnErrorCode: "FREE_DAILY_LIMIT_REACHED",
          turnError:
            "Daily free limit reached (5 messages per day). Upgrade to Plus or Builder to continue chatting.",
        },
        false,
      ),
    ).toMatchObject({ text: "Daily limit reached (5/day)", action: "billing" });
    expect(
      resolveTurnStopNotice(
        {
          turnErrorCode: "FREE_DAILY_LIMIT_REACHED",
          turnError: "Internal 12345 messages per day.",
        },
        false,
      ),
    ).toMatchObject({ text: "Daily message limit reached", action: "billing" });
  });
  test("chat-run concurrency stays distinct from a workspace limit", () => {
    expect(
      resolveTurnStopNotice(
        {
          turnErrorCode: "CHAT_RUN_CONCURRENCY_REACHED",
          turnError:
            "Up to 6 chats can run at once on your plan. Wait for one to finish.",
        },
        false,
      ),
    ).toEqual({
      text: "Chat limit reached",
      detail: "6 concurrent chats on your plan. Wait for a run to finish.",
      isHardError: false,
    });
    expect(
      resolveTurnStopNotice(
        {
          turnErrorCode: "CHAT_RUN_CONCURRENCY_REACHED",
          turnError:
            "Up to 6 chats can run at once in the same chat group. Wait for one to finish.",
        },
        false,
      ),
    ).toEqual({
      text: "Chat limit reached",
      detail:
        "6 concurrent chats in this chat group. Wait for a run to finish.",
      isHardError: false,
    });
  });
  test("only trusted account metadata offers billing or usage options", () => {
    for (const code of [
      "SANDBOX_CAPACITY_UNAVAILABLE",
      "WORKSPACE_RECOVERY_REQUIRED",
      "SANDBOX_LIMIT_REACHED",
      "PER_SANDBOX_CONCURRENCY_REACHED",
      "CHAT_RUN_CONCURRENCY_REACHED",
      "FREE_TIER_TEMPORARILY_DISABLED",
      "SETUP_BLOCKED",
    ] as const) {
      const notice = resolveTurnStopNotice(
        { turnErrorCode: code, turnError: "Workspace notice" },
        false,
      );
      expect(notice?.isHardError).toBe(false);
      expect(notice?.action).toBeUndefined();
    }
    expect(
      resolveTurnStopNotice(
        { turnError: "Model quota reached. Switch models or try again later." },
        false,
      )?.action,
    ).toBeUndefined();
    expect(
      resolveTurnStopNotice({ turnError: "Stopped." }, false),
    ).toMatchObject({ text: "Stopped", isHardError: false });
    expect(
      resolveTurnStopNotice(
        {
          turnError:
            "This turn reached its step limit before finishing. Saved progress is available; send a follow-up to continue.",
        },
        false,
      ),
    ).toMatchObject({ text: "Step limit reached", isHardError: false });
    expect(
      resolveTurnStopNotice({ creditExhausted: true }, false)?.action,
    ).toBe("billing");
    expect(
      resolveTurnStopNotice({ turnSpendCapped: true }, false)?.action,
    ).toBeUndefined();
  });
  test("streaming errors and ordinary text do not disappear; different notice takes priority", () => {
    const text = "Workspace failed.";
    const message = makeMessage([{ type: "text", text }]);
    expect(
      buildAssistantTurnFlow(message, false).flow.filter(
        (chunk) => chunk.kind === "text",
      ),
    ).toHaveLength(1);
    expect(
      buildAssistantTurnFlow(
        { ...message, metadata: { turnError: text } },
        true,
      ).flow.filter((chunk) => chunk.kind === "text"),
    ).toHaveLength(1);
    expect(resolveTurnStopNotice({ turnError: text }, true)).toBeNull();
    expect(
      resolveTurnStopNotice({ windowExhausted: true, turnError: text }, false),
    ).toEqual({
      text: "Usage limit reached",
      isHardError: false,
      action: "usage",
    });
    expect(
      buildAssistantTurnFlow(
        { ...message, metadata: { windowExhausted: true, turnError: text } },
        false,
      ).flow.filter((chunk) => chunk.kind === "text"),
    ).toHaveLength(1);
  });
});
