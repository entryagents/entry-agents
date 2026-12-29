const WORKFLOW_HOOKS_REGISTERED_KEY = Symbol.for(
  "entry-agents.workflow.lifecycleHooksRegistered",
);

async function registerWorkflowHooks(): Promise<void> {
  const { registerLifecycleHooks } = await import("workflow/api");
  registerLifecycleHooks({
    async onRunFailed({ run, workflowName, error }) {
      if (!workflowName.includes("runAgentWorkflow")) {
        return;
      }

      const workflowRunId = run.runId;
      const errorCode = error.errorCode ?? "UNKNOWN";
      const causeMessage =
        error.cause instanceof Error
          ? error.cause.message
          : typeof error.cause === "string"
            ? error.cause
            : error.message;

      console.error(
        `[workflow-lifecycle] runAgentWorkflow failed (${errorCode}) for run ${workflowRunId}: ${causeMessage}`,
      );

      try {
        const [{ db }, { chatDiagnosticEvents, chats, sessions }, { eq }] =
          await Promise.all([
            import("@/lib/db/client"),
            import("@/lib/db/schema"),
            import("drizzle-orm"),
          ]);

        const [stuckChat] = await db
          .select({
            id: chats.id,
            sessionId: chats.sessionId,
            activeStreamId: chats.activeStreamId,
            userId: sessions.userId,
          })
          .from(chats)
          .innerJoin(sessions, eq(sessions.id, chats.sessionId))
          .where(eq(chats.activeStreamId, workflowRunId))
          .limit(1);

        if (!stuckChat) {
          return;
        }

        const [
          { compareAndSetChatActiveStreamId, setChatRunStatus },
          { releaseUserBillingTurn },
        ] = await Promise.all([
          import("@/lib/db/sessions"),
          import("@/lib/billing/credit-ledger"),
        ]);

        await Promise.allSettled([
          setChatRunStatus(stuckChat.id, "failed", {
            onlyIfActiveStreamId: workflowRunId,
          }),
          compareAndSetChatActiveStreamId(stuckChat.id, workflowRunId, null),
          releaseUserBillingTurn(stuckChat.userId, workflowRunId),
          db.insert(chatDiagnosticEvents).values({
            id: crypto.randomUUID(),
            chatId: stuckChat.id,
            sessionId: stuckChat.sessionId,
            workflowRunId,
            userId: stuckChat.userId,
            eventType: "workflow-runtime-failed",
            detailsJson: {
              errorCode,
              workflowName,
              message: causeMessage.slice(0, 500),
            },
          }),
        ]);
      } catch (cleanupErr) {
        console.error(
          `[workflow-lifecycle] Failed to clean up after run ${workflowRunId}:`,
          cleanupErr,
        );
      }
    },
  });
}

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const g = globalThis as Record<PropertyKey, unknown>;

  // Next's build instrumentation is skipped by Next itself. At runtime,
  // validate opt-in (or missing non-Vercel production backend) before any
  // Workflow API import can resolve a World. Ordinary Vercel stays unchanged.
  const selfHosted =
    process.env.ENTRY_WORKFLOW_BACKEND !== undefined ||
    process.env.WORKFLOW_TARGET_WORLD === "@workflow/world-postgres" ||
    (process.env.NODE_ENV === "production" &&
      !process.env.VERCEL_DEPLOYMENT_ID);
  const workerStartup = selfHosted
    ? await import("@/lib/workflow-postgres-startup")
    : null;
  workerStartup?.shouldStartPostgresWorkflowWorker(process.env);
  if (selfHosted) {
    const { readBotEnvironment, resolveIngressConfig } =
      await import("@/lib/bot-protection/ingress-config");
    const config = resolveIngressConfig(readBotEnvironment());
    if (!config) throw new Error("Invalid self-host ingress configuration");
    const { validateIngressStore } =
      await import("@/lib/bot-protection/ingress-limit");
    await validateIngressStore(config);
  }

  if (!g[WORKFLOW_HOOKS_REGISTERED_KEY]) {
    g[WORKFLOW_HOOKS_REGISTERED_KEY] = registerWorkflowHooks();
  }
  await (g[WORKFLOW_HOOKS_REGISTERED_KEY] as Promise<void>);

  await workerStartup?.startConfiguredWorkflowWorker(
    process.env,
    g,
    async () => {
      const { getWorld } = await import("workflow/runtime");
      return getWorld();
    },
  );
}
