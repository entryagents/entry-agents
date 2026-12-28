/**
 * Serializes all stream-opening operations (`sendMessage`, `regenerate`,
 * `resumeStream`) on a single `Chat` instance so two `AbstractChat.makeRequest`
 * coroutines can NEVER run concurrently.
 *
 * Why this is structurally necessary:
 * `@ai-sdk/react`'s `AbstractChat.makeRequest()` has no re-entrancy lock and
 * unconditionally runs `setStatus("ready")`, `onFinish()`, and
 * `this.activeResponse = undefined` in its `finally` block. If a second
 * `resumeStream()` starts before the first `makeRequest()` exits `finally`,
 * both coroutines hold separate `activeResponse.state.message` clones and
 * ping-pong `replaceMessage()` on every chunk — and when the first exits, its
 * `finally` clobbers the second stream's status and `activeResponse`.
 */
export class SingleFlightStreamController {
  private activePromise: Promise<void> | null = null;
  private activeKind: "send" | "resume" | null = null;
  private generation = 0;
  private suppressedFinishGenerations = new Set<number>();
  private replacementPending = false;

  isActive(): boolean {
    return this.activePromise !== null || this.replacementPending;
  }

  getActiveKind(): "send" | "resume" | null {
    return this.activeKind;
  }

  getGeneration(): number {
    return this.generation;
  }

  /**
   * Returns true if the given generation was intentionally aborted to start a
   * replacement stream (e.g., reconnect), so `onFinish` can ignore its cleanup.
   */
  isSuppressedGeneration(gen: number): boolean {
    return this.suppressedFinishGenerations.has(gen);
  }

  /**
   * Schedule a handoff from the SDK finish callback, after that exact request
   * has settled. A newer stream or suppressed generation invalidates it.
   */
  async afterGenerationSettles(
    gen: number,
    callback: () => Promise<void> | void,
  ): Promise<boolean> {
    const pending = this.activePromise;
    if (
      !pending ||
      gen !== this.generation ||
      this.isSuppressedGeneration(gen)
    ) {
      return false;
    }
    await pending;
    if (
      this.generation !== gen ||
      this.isActive() ||
      this.isSuppressedGeneration(gen)
    ) {
      return false;
    }
    await callback();
    return true;
  }

  /**
   * Runs a stream operation exclusively.
   * - If `forceReplace` is false and an operation is already active, returns
   *   `false` immediately without starting a duplicate stream.
   * - If `forceReplace` is true, aborts the previous operation and waits for
   *   its `finally` block to finish BEFORE starting the new operation.
   */
  async runExclusive<T>(opts: {
    kind: "send" | "resume";
    forceReplace?: boolean;
    abortPrevious?: () => Promise<void> | void;
    settleTimeoutMs?: number;
    execute: (generation: number) => Promise<T>;
  }): Promise<{ ran: true; value: T } | { ran: false }> {
    if (this.replacementPending) {
      return { ran: false };
    }

    const previous = this.activePromise;
    if (previous) {
      if (!opts.forceReplace) {
        return { ran: false };
      }
      this.replacementPending = true;
      this.suppressedFinishGenerations.add(this.generation);
      // Fence both abort and the old parser. A late abort must not affect a
      // successor, and a timed-out reader must never overlap a new parser.
      const settled = Promise.all([
        previous,
        Promise.resolve()
          .then(() => opts.abortPrevious?.())
          .catch(() => {}),
      ]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const completed = await Promise.race([
        settled.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(
            () => resolve(false),
            opts.settleTimeoutMs ?? 1500,
          );
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (!completed) {
        void settled.then(() => {
          this.replacementPending = false;
        });
        return { ran: false };
      }
      this.replacementPending = false;
    }

    const myGen = ++this.generation;
    this.activeKind = opts.kind;

    let result!: T;
    let thrownError: unknown = null;
    let didThrow = false;

    // Defer executor until the active promise is installed, including sync throws.
    const promise = Promise.resolve().then(async () => {
      try {
        result = await opts.execute(myGen);
      } catch (err) {
        thrownError = err;
        didThrow = true;
      } finally {
        if (this.generation === myGen) {
          this.activePromise = null;
          this.activeKind = null;
        }
        // Retain suppression marker briefly so trailing microtask onFinish sees it,
        // then prune to avoid unbounded growth.
        if (this.suppressedFinishGenerations.size > 16) {
          const oldest = this.suppressedFinishGenerations.values().next().value;
          if (oldest !== undefined)
            this.suppressedFinishGenerations.delete(oldest);
        }
      }
    });

    this.activePromise = promise;
    await promise;

    if (didThrow) {
      throw thrownError;
    }
    return { ran: true, value: result };
  }
}
