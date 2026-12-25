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
