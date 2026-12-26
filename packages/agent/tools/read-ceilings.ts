/**
 * Harness-engineered read windowing, modeled on Command Code's read
 * tool (commandcode.ai/docs/eng/read-tool).
 *
 * Every capability here is a token-budget decision multiplied by the
 * number of reads a session makes: a read tool that returns a 5MB
 * lockfile, or a 3,900-char minified line, quietly spends the context
 * window on bytes the model never needed — and that junk stays in the
 * window for every turn after. The helpers below enforce three
 * ceilings, precompute resume offsets, and dedup unchanged re-reads so
 * repeated reads stop costing anything.
 */

/** Ceiling 1: the line window (ordinary long files). */
export const READ_MAX_LINES = 2_000;
/** Ceiling 2: the byte budget (logs and other wide-content files). */
export const READ_BYTE_CEILING = 25 * 1024;
/** Ceiling 3: the per-line clamp (minified bundles that are one line). */
export const READ_MAX_LINE_CHARS = 2_000;

export interface SelectedLines {
  /** 1-based line number of the first returned line. */
  startLine: number;
  /** 1-based line number of the LAST returned line (inclusive). */
  endLine: number;
  lines: string[];
  /** True when the window cut anything the file contains. */
  truncated: boolean;
}

/**
 * Splits normalized content into lines WITHOUT the phantom trailing entry
 * a naive `content.split("\n")` produces.
 *
 * A trailing newline TERMINATES the last line; it does not start a new one.
 * Without this, reading "one\ntwo\nthree\n" reports `totalLines: 4` and
 * emits a blank `4: ` row -- the model then trusts a file length that is one
 * greater than the real one, and the read-before-edit gate's "startLine from
 * the read output" guidance inherits the same off-by-one. A genuinely blank
 * final line ("one\ntwo\n\n") still survives, because only ONE trailing
 * empty entry is removed.
 */
export function splitLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/** Strips a UTF-8 BOM and normalizes CRLF to LF. */
export function normalizeFileContent(content: string): string {
  const withoutBom =
    content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  return withoutBom.replace(/\r\n/g, "\n");
}

/** NUL byte in the head of the content means it isn't text. */
export function isLikelyBinary(content: string): boolean {
  return content.slice(0, 8_192).includes("\x00");
}

/** Device and virtual file paths are refused before any I/O. */
export function isDevicePath(filePath: string): boolean {
  return (
    /^\/dev\/(stdin|stdout|stderr|zero|full|random|urandom|null)(\/|$)/.test(
      filePath,
    ) ||
    /^\/dev\/[^/]+$/.test(filePath) ||
    /^\/proc\/\d+\/fd/.test(filePath)
  );
}

export function clampLine(
  line: string,
  maxChars = READ_MAX_LINE_CHARS,
): { line: string; clampedChars: number } {
  if (line.length <= maxChars) {
    return { line, clampedChars: 0 };
  }
  // Never split a UTF-16 surrogate pair at the clamp boundary.
  const last = line.charCodeAt(maxChars - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
  return {
    line: `${line.slice(0, end)} … [line clamped: ${line.length - end} more chars]`,
    clampedChars: line.length - end,
  };
}

/**
 * Line-window selection with Command Code semantics:
 * - offset >= 1 (default): read from that line forward, up to `limit`.
 * - offset < 0: read the TAIL — offset=-50 means "the last 50 lines".
 */
export function selectLines(
  lines: string[],
  {
    offset = 1,
    limit = READ_MAX_LINES,
  }: { offset?: number; limit?: number } = {},
): SelectedLines {
  const totalLines = lines.length;
  const normalizedLimit =
    Number.isFinite(limit) && limit >= 1
      ? Math.min(READ_MAX_LINES, Math.trunc(limit))
      : READ_MAX_LINES;
  const normalizedOffset = Number.isFinite(offset) ? Math.trunc(offset) : 1;

  let startIdx: number;
  let endIdx: number;

  if (normalizedOffset < 0) {
    startIdx = Math.max(0, totalLines + normalizedOffset);
    endIdx = Math.min(totalLines, startIdx + normalizedLimit);
  } else {
    // Clamp to totalLines, not just to 0: an offset past EOF used to
    // yield startLine > endLine (e.g. offset 50 on a 10-line file gave
    // startLine 50, endLine 10) -- an inverted range the model then
    // tried to reason about. A past-EOF offset is a legitimate "read
    // from here" that simply has nothing left.
    startIdx = Math.min(totalLines, Math.max(0, normalizedOffset - 1));
    endIdx = Math.min(totalLines, startIdx + normalizedLimit);
  }

  const selected = lines.slice(startIdx, endIdx);

  return {
    startLine: startIdx + 1,
    endLine: endIdx,
    lines: selected,
    truncated: endIdx < totalLines,
  };
}

/**
 * Applies the byte ceiling AFTER the line window: accumulate lines
 * until the budget is spent. Returns the (possibly shorter) selection
 * plus the precomputed resume offset — no pagination arithmetic for
 * the model to get wrong.
 */
export function applyByteCeiling(
  selection: SelectedLines,
  maxBytes = READ_BYTE_CEILING,
): SelectedLines & { nextOffset: number | null } {
  const budget = Math.floor(maxBytes);
  if (!Number.isFinite(budget) || budget < 1) {
    throw new RangeError("Read byte budget must be positive");
  }
  let used = 0;
  let firstLineClamped = false;
  const kept: string[] = [];

  for (const line of selection.lines) {
    const lineNumber = selection.startLine + kept.length;
    // Account for actual UTF-8 bytes, the rendered line number and newline.
    const framingBytes = Buffer.byteLength(`${lineNumber}: \n`, "utf8");
    const cost = Buffer.byteLength(line, "utf8") + framingBytes;
    if (used + cost > budget) {
      if (kept.length > 0) break;
      // Normal reads already clamp individual lines; defend this helper
      // against a single wider line anyway. Returning zero lines with the
      // same nextOffset would trap the model in a read loop.
      const marker = " … [line clamped by byte ceiling]";
      const available =
        budget - framingBytes - Buffer.byteLength(marker, "utf8");
      if (available < 0) {
        throw new RangeError("Read byte budget too small for a numbered line");
      }
      let prefixBytes = 0;
      let prefixEnd = 0;
      for (const character of line) {
        const bytes = Buffer.byteLength(character, "utf8");
        if (prefixBytes + bytes > available) break;
        prefixBytes += bytes;
        prefixEnd += character.length;
      }
      kept.push(line.slice(0, prefixEnd) + marker);
      firstLineClamped = true;
      break;
    }
    kept.push(line);
    used += cost;
  }

  const moreLines = kept.length < selection.lines.length || selection.truncated;
  const endLine = selection.startLine + kept.length - 1;

  return {
    ...selection,
    lines: kept,
    endLine: Math.max(endLine, 0),
    truncated: moreLines || firstLineClamped,
    // The model may continue at the next unseen line, never the same line.
    // For a single clamped final line, there is no next *line* to read.
    nextOffset: moreLines ? selection.startLine + kept.length : null,
  };
}

function djb2Hex(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16);
}

export function hashFileContent(content: string): string {
  return `${content.length}:${djb2Hex(content)}`;
}

const MAX_DEDUP_ENTRIES = 512;
export type ReadDedupStore = Map<string, string>;

// Scope unchanged-read evidence to one actual tool invocation context.
// A process-global path/hash cache can claim another chat already saw the
// result or suppress a read after context reconstruction/compaction.
const dedupByContext = new WeakMap<object, ReadDedupStore>();

export function getReadDedupStore(
  context: unknown,
): ReadDedupStore | undefined {
  if (!context || typeof context !== "object") return undefined;
  let store = dedupByContext.get(context);
  if (!store) {
    store = new Map();
    dedupByContext.set(context, store);
  }
  return store;
}

/** Exact-window unchanged notice is consumed on hit so another read restores content. */
export function checkUnchangedRead(
  store: ReadDedupStore | undefined,
  key: string,
  contentHash: string,
): boolean {
  const seen = store?.get(key);
  if (store && seen === contentHash) {
    store.delete(key);
    return true;
  }
  return false;
}

export function recordRead(
  store: ReadDedupStore | undefined,
  key: string,
  contentHash: string,
): void {
  if (!store) return;
  if (store.size >= MAX_DEDUP_ENTRIES) {
    const oldest = store.keys().next();
    if (!oldest.done) store.delete(oldest.value);
  }
  store.set(key, contentHash);
}
