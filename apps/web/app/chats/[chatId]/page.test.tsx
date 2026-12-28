import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { ReactElement } from "react";
import type { AvailableModel } from "@/lib/models";

const user = { id: "fixture-owner" };
const sessionRecord = {
  id: "fixture-session",
  userId: user.id,
  kind: "interactive",
};
const chat = {
  id: "fixture-chat",
  sessionId: sessionRecord.id,
  modelId: "fixture-model",
  title: "Fixture chat",
  updatedAt: new Date("2026-01-01T00:00:01Z"),
};
const dbMessages = [
  {
    id: "user-message",
    role: "user",
    parts: [{ type: "text", text: "question" }],
    createdAt: new Date("2026-01-01T00:00:00Z"),
  },
  {
    id: "assistant-message",
    role: "assistant",
    parts: [{ type: "text", text: "answer" }],
    createdAt: new Date("2026-01-01T00:00:01Z"),
  },
];
let catalogMode: "ready" | "pending" | "error" = "ready";
let viewerId = user.id;
let catalogCalls = 0;
let finishCatalog: ((models: AvailableModel[]) => void) | undefined;
const model = {
  id: chat.modelId,
  name: "Fixture model",
  owned_by: "fixture",
  modelType: "language",
  context_window: 64000,
  capabilities: [],
} satisfies AvailableModel;

mock.module("next/headers", () => ({
  headers: async () => new Headers({ host: "fixture.test" }),
}));
mock.module("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
}));
mock.module("@/lib/session/get-server-session", () => ({
  getServerSession: async () => ({
    user: { id: viewerId },
    authProvider: "vercel",
  }),
}));
mock.module("@/lib/db/sessions", () => ({
  getChatById: async () => chat,
  getChatMessages: async () => dbMessages,
  getChatsBySessionId: async () => [chat],
  getChatSummariesBySessionId: async () => [chat],
}));
mock.module("@/lib/db/sessions-cache", () => ({
  getSessionByIdCached: async () => sessionRecord,
}));
mock.module("@/lib/db/user-preferences", () => ({
  getUserPreferences: async () => ({ defaultModelId: chat.modelId }),
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => false }));
mock.module("@/lib/db/automations", () => ({
  getAutomationRunByChatId: async () => undefined,
  getPrReviewRunByChatId: async () => undefined,
}));
mock.module("@/lib/chat/managed-chat-presentation", () => ({
  buildManagedChatPresentation: () => undefined,
  reviewPublicationFromRun: () => undefined,
}));
mock.module("@/lib/models-with-context", () => ({
  fetchAvailableLanguageModelsWithCachedContext: async () => {
    catalogCalls++;
    if (catalogMode === "pending")
      return new Promise<AvailableModel[]>((resolve) => {
        finishCatalog = resolve;
      });
    if (catalogMode === "error") throw new Error("Fixture gateway unavailable");
    return [model];
  },
}));
mock.module("@/components/diffs-provider", () => ({
  DiffsProvider: () => null,
}));
mock.module(
  "@/app/sessions/[sessionId]/chats/[chatId]/session-chat-content",
  () => ({ SessionChatContent: () => null }),
);
mock.module(
  "@/app/sessions/[sessionId]/chats/[chatId]/session-chat-context",
  () => ({ SessionChatProvider: () => null }),
);
mock.module("@/app/sessions/[sessionId]/session-layout-shell", () => ({
  SessionLayoutShell: () => null,
}));
mock.module("./loading", () => ({ default: () => null }));

const { default: ChatPage } = await import("./page");
type RouteElement = ReactElement<{ children: ReactElement }>;
const params = { params: Promise.resolve({ chatId: chat.id }) };
async function renderRoute() {
  const suspense = ChatPage(params) as RouteElement;
  // Execute the actual async server component behind the route's Suspense
  // boundary; mocked storage, auth and gateway ensure no production calls.
  const content = suspense.props.children;
  const shell = await (
    content.type as unknown as (props: typeof params) => Promise<RouteElement>
  )(params);
  const diffs = shell.props.children as RouteElement;
  const provider = diffs.props.children as ReactElement<{
    chat: typeof chat;
    initialMessages: typeof dbMessages;
    initialModelOptions: { id: string; contextWindow: number }[];
  }>;
  return provider.props;
}

beforeEach(() => {
  catalogMode = "ready";
  viewerId = user.id;
  catalogCalls = 0;
  finishCatalog = undefined;
});

describe("existing chat first paint", () => {
  test("warm catalog preserves the selected model and live context metadata", async () => {
    const route = await renderRoute();
    expect(route.chat.modelId).toBe(chat.modelId);
    expect(route.initialModelOptions).toMatchObject([
      { id: chat.modelId, contextWindow: 64000 },
    ]);
    expect(route.initialMessages.map((message) => message.id)).toEqual(
      dbMessages.map((message) => message.id),
    );
    expect(catalogCalls).toBe(1);
  });
  test("a held catalog cannot prevent first paint, alter the selected model, or remove transcript messages", async () => {
    catalogMode = "pending";
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const route = await Promise.race([
        renderRoute(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Route blocked on gateway")),
            1500,
          );
        }),
      ]);
      expect(finishCatalog).toBeDefined();
      expect(catalogCalls).toBe(1);
      expect(route.initialModelOptions).toEqual([]);
      expect(route.chat.modelId).toBe(chat.modelId);
      expect(route.initialMessages.map((message) => message.parts)).toEqual(
        dbMessages.map((message) => message.parts),
      );
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      finishCatalog?.([model]);
    }
  });
  test("failed catalog also renders the transcript without inventing a model", async () => {
    catalogMode = "error";
    const route = await renderRoute();
    expect(route.initialModelOptions).toEqual([]);
    expect(route.chat.modelId).toBe(chat.modelId);
    expect(route.initialMessages).toHaveLength(2);
  });
  test("unauthorized viewers cannot trigger the optional catalog request", async () => {
    viewerId = "different-owner";
    await expect(renderRoute()).rejects.toThrow("redirect:/");
    expect(catalogCalls).toBe(0);
  });
});
