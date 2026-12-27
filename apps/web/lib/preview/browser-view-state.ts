/** Maps a pointer into the centered object-contain screenshot. Letterbox space
 * is not interactive; never clamp an outside tap onto a nearby remote control. */
export function mapContainedViewportPoint(
  rect: { left: number; top: number; width: number; height: number },
  intrinsic: { width: number; height: number },
  x: number,
  y: number,
): { x: number; y: number } | null {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    intrinsic.width <= 0 ||
    intrinsic.height <= 0
  )
    return null;
  const scale = Math.min(
    rect.width / intrinsic.width,
    rect.height / intrinsic.height,
  );
  const width = intrinsic.width * scale;
  const height = intrinsic.height * scale;
  const localX = x - rect.left - (rect.width - width) / 2;
  const localY = y - rect.top - (rect.height - height) / 2;
  if (localX < 0 || localY < 0 || localX >= width || localY >= height)
    return null;
  return {
    x: Math.min(intrinsic.width - 1, Math.round(localX / scale)),
    y: Math.min(intrinsic.height - 1, Math.round(localY / scale)),
  };
}

export function canPollPreview(input: {
  active: boolean;
  visible: boolean;
  pendingActions: number;
  frameInFlight: boolean;
}): boolean {
  return (
    input.active &&
    input.visible &&
    !input.pendingActions &&
    !input.frameInFlight
  );
}

/** Foreground screenshot requests are serialized with user actions. Never allow
 * a delayed frame to race an action that uses the shared screenshot file. */
export function createPreviewCommandLane() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(command: () => Promise<T>): Promise<T> {
      const next = tail.then(command, command);
      tail = next.catch(() => undefined);
      return next;
    },
  };
}

/** The API limits input to 500 UTF-16 code units. Preserve Unicode characters. */
export function chunkBrowserText(text: string, maxLength = 500): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const char of text) {
    if (chunk.length + char.length > maxLength) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

/** The remote browser is untrusted; never open its raw navigation metadata in
 * the authenticated application's own browser. Only absolute HTTP(S) URLs
 * without embedded credentials can be offered as external navigation. */
export function safeExternalPreviewUrl(raw: string | null): string | null {
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    )
      return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

type BrowserTouchPoint = Pick<Touch, "identifier" | "clientX" | "clientY">;

/** Track a single finger for remote scrolling. Multitouch, horizontal drags
 * and cancelled gestures must never be converted into a remote click/scroll. */
export function createBrowserTouchTracker() {
  let start: BrowserTouchPoint | null = null;
  let moved = false;
  let suppressUntil = 0;
  const suppress = (now: number) => {
    suppressUntil = now + 500;
  };
  const cancel = (now: number) => {
    start = null;
    moved = false;
    suppress(now);
  };
  return {
    start(touches: ArrayLike<BrowserTouchPoint>, now: number) {
      if (touches.length !== 1) {
        cancel(now);
        return;
      }
      const touch = touches[0]!;
      start = {
        identifier: touch.identifier,
        clientX: touch.clientX,
        clientY: touch.clientY,
      };
      moved = false;
      suppressUntil = 0;
    },
    move(touches: ArrayLike<BrowserTouchPoint>, now: number) {
      const touch = touches[0];
      if (
        !start ||
        touches.length !== 1 ||
        touch?.identifier !== start.identifier
      ) {
        cancel(now);
        return;
      }
      if (
        Math.hypot(
          start.clientX - touch.clientX,
          start.clientY - touch.clientY,
        ) > 10
      ) {
        moved = true;
        suppress(now);
      }
    },
    end(remaining: number, changed: ArrayLike<BrowserTouchPoint>, now: number) {
      const origin = start;
      const touch = Array.from(changed).find(
        (point) => point.identifier === origin?.identifier,
      );
      start = null;
      if (!origin || !touch || remaining !== 0 || changed.length !== 1) {
        cancel(now);
        return null;
      }
      const dx = origin.clientX - touch.clientX;
      const dy = origin.clientY - touch.clientY;
      if (moved || Math.hypot(dx, dy) > 10) suppress(now);
      moved = false;
      if (Math.abs(dy) < 16 || Math.abs(dx) > Math.abs(dy)) return null;
      return {
        clientX: touch.clientX,
        clientY: touch.clientY,
        dy: Math.max(-1600, Math.min(1600, dy * 2.4)),
      };
    },
    cancel,
    shouldSuppressClick(now: number) {
      return now < suppressUntil;
    },
  };
}
