export const ENTRY_PIDS_DIR = "/tmp/entry_pids";
export const ENTRY_PIDS_REGISTRY = "/tmp/entry_pids/registry.json";

export interface RegisteredSandboxProcess {
  id: string;
  pid: number;
  command: string;
  cwd: string;
  startedAt: number;
  logPath: string;
  alive?: boolean;
  statusLine?: string;
  recentLogs?: string;
}

export interface CompletedBackgroundTask {
  id: string;
  exitCode: number | null;
  command: string;
  cwd: string;
  startedAt: number | null;
  finishedAt: number | null;
  logPath: string;
  outputTail: string;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Build a POSIX shell script that spawns `command` as a true daemon:
 * - New session (`setsid`) + `nohup` + stdin from `/dev/null` + `disown -a`
 * - Redirects stdout/stderr to `/tmp/entry_pids/<id>.log`
 * - Records PID + metadata in `/tmp/entry_pids/<id>.pid` and `<id>.meta.json`
 * - Writes `/tmp/entry_pids/<id>.done.json` with exit code and timestamp on exit
 *   so the agent runtime can automatically notify the model when the task finishes
 * - Prints `<pid>` on stdout
 */
export function buildDetachedSpawnScript(
  command: string,
  commandId: string,
  cwd: string,
): string {
  const safeId = commandId.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const logPath = `${ENTRY_PIDS_DIR}/${safeId}.log`;
  const pidPath = `${ENTRY_PIDS_DIR}/${safeId}.pid`;
  const metaPath = `${ENTRY_PIDS_DIR}/${safeId}.meta.json`;
  const donePath = `${ENTRY_PIDS_DIR}/${safeId}.done.json`;
  const metaJson = JSON.stringify({
    id: safeId,
    command,
    cwd,
    startedAt: Date.now(),
    logPath,
  });

  // Wrap the user command so exit code + completion timestamp are persisted
  // atomically to <id>.done.json the instant the background job finishes.
  // Single-quote both layers so `$?`, `$__entry_ec`, and user `$VAR`s expand
  // inside the daemon shell, never prematurely in the parent shell.
  const wrappedCommand = [
    `bash -c ${shellSingleQuote(command)}`,
    `__entry_ec=$?`,
    `__entry_fin=$(date +%s000 2>/dev/null || echo 0)`,
    `printf '{"exitCode":%s,"finishedAt":%s}' "$__entry_ec" "$__entry_fin" > ${donePath}.tmp && mv ${donePath}.tmp ${donePath}`,
    `exit $__entry_ec`,
  ].join("; ");

  return [
    `mkdir -p ${ENTRY_PIDS_DIR}`,
    `rm -f ${donePath} ${donePath}.tmp ${ENTRY_PIDS_DIR}/${safeId}.notified`,
    `printf '%s' ${shellSingleQuote(metaJson)} > ${metaPath}`,
    `setsid nohup bash -c ${shellSingleQuote(wrappedCommand)} > ${logPath} 2>&1 < /dev/null &`,
    `EPID=$!`,
    `echo "$EPID" > ${pidPath}`,
    `disown -a 2>/dev/null || true`,
    `echo "$EPID"`,
  ].join("\n");
}

/**
 * Build a fast shell script that checks a specific list of background process
 * IDs for newly completed tasks (`.done.json` exists and `.notified` does not),
 * emits their exit code + metadata + tail logs, and marks `.notified` so each
 * completion is delivered at most once even across workflow resumes.
 */
export function buildCompletedTasksPollScript(
  processIds: readonly string[],
  tailLines = 30,
): string {
  const safeIds = Array.from(
    new Set(
      processIds
        .map((id) => id.replace(/[^a-zA-Z0-9_.-]/g, "_"))
        .filter((id) => id.length > 0),
    ),
  );
  if (safeIds.length === 0) {
    return "true";
  }
  const safeTail = Math.max(1, Math.min(100, Math.floor(tailLines)));
  const idList = safeIds.map((id) => JSON.stringify(id)).join(" ");

  return `
for id in ${idList}; do
  donefile="${ENTRY_PIDS_DIR}/$id.done.json"
  notified="${ENTRY_PIDS_DIR}/$id.notified"
  metafile="${ENTRY_PIDS_DIR}/$id.meta.json"
  logfile="${ENTRY_PIDS_DIR}/$id.log"
  [ -f "$donefile" ] || continue
  [ -f "$notified" ] && continue
  touch "$notified" 2>/dev/null || true
  echo "---ENTRY_DONE---"
  echo "ID:$id"
  echo "DONE:$(cat "$donefile" 2>/dev/null)"
  echo "META:$(cat "$metafile" 2>/dev/null)"
  if [ -f "$logfile" ]; then
    echo "LOGS_START"
    tail -n ${safeTail} "$logfile" 2>/dev/null || true
    echo "LOGS_END"
  fi
done
`.trim();
}

export function parseCompletedTasksOutput(
  stdout: string,
): CompletedBackgroundTask[] {
  if (!stdout || !stdout.includes("---ENTRY_DONE---")) {
    return [];
  }
  const results: CompletedBackgroundTask[] = [];
  const blocks = stdout.split("---ENTRY_DONE---").slice(1);
  for (const block of blocks) {
    const lines = block.split("\n");
    let id = "";
    let exitCode: number | null = null;
    let finishedAt: number | null = null;
    let command = "";
    let cwd = "";
    let startedAt: number | null = null;
    let logPath = "";
    const logLines: string[] = [];
    let inLogs = false;

    for (const line of lines) {
      if (line === "LOGS_START") {
        inLogs = true;
        continue;
      }
      if (line === "LOGS_END") {
        inLogs = false;
        continue;
      }
      if (inLogs) {
        logLines.push(line);
        continue;
      }
      if (line.startsWith("ID:")) {
        id = line.slice(3).trim();
      } else if (line.startsWith("DONE:")) {
        try {
          const parsed = JSON.parse(line.slice(5)) as {
            exitCode?: unknown;
            finishedAt?: unknown;
          };
          if (
            typeof parsed.exitCode === "number" &&
            Number.isFinite(parsed.exitCode)
          ) {
            exitCode = parsed.exitCode;
          }
          if (
            typeof parsed.finishedAt === "number" &&
            Number.isFinite(parsed.finishedAt) &&
            parsed.finishedAt > 0
          ) {
            finishedAt = parsed.finishedAt;
          }
        } catch {
          // Ignore malformed done payload
        }
      } else if (line.startsWith("META:")) {
        try {
          const parsed = JSON.parse(line.slice(5)) as {
            command?: string;
            cwd?: string;
            startedAt?: number;
            logPath?: string;
          };
          command = parsed.command ?? "";
          cwd = parsed.cwd ?? "";
          startedAt =
            typeof parsed.startedAt === "number" ? parsed.startedAt : null;
          logPath = parsed.logPath ?? "";
        } catch {
          // Ignore malformed meta payload
        }
      }
    }

    if (id) {
      results.push({
        id,
        exitCode,
        command,
        cwd,
        startedAt,
        finishedAt,
        logPath: logPath || `${ENTRY_PIDS_DIR}/${id}.log`,
        outputTail: logLines.join("\n").trim(),
      });
    }
  }
  return results;
}

/**
 * Build a shell script that inspects `/tmp/entry_pids/*.meta.json`, checks live
 * `kill -0 <pid>` + `ps` + listening sockets, and optionally tails logs.
 */
export function buildProcessStatusScript(
  processId?: string,
  tailLines = 30,
): string {
  const safeTail = Math.max(1, Math.min(200, Math.floor(tailLines)));
  const targetId = processId ? processId.replace(/[^a-zA-Z0-9_.-]/g, "_") : "";

  return `
mkdir -p ${ENTRY_PIDS_DIR}
TARGET_ID=${JSON.stringify(targetId)}
TAIL_LINES=${safeTail}
echo "=== PROCESSES ==="
for meta in ${ENTRY_PIDS_DIR}/*.meta.json; do
  [ -e "$meta" ] || continue
  base=$(basename "$meta" .meta.json)
  if [ -n "$TARGET_ID" ] && [ "$base" != "$TARGET_ID" ]; then
    continue
  fi
  pidfile="${ENTRY_PIDS_DIR}/$base.pid"
  logfile="${ENTRY_PIDS_DIR}/$base.log"
  donefile="${ENTRY_PIDS_DIR}/$base.done.json"
  pid=""
  [ -f "$pidfile" ] && pid=$(cat "$pidfile" 2>/dev/null | tr -d '[:space:]')
  alive="false"
  psinfo=""
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    alive="true"
    psinfo=$(ps -p "$pid" -o pid=,ppid=,stat=,etime=,comm= 2>/dev/null | tr -s ' ')
  fi
  echo "---ENTRY_PROC---"
  echo "ID:$base"
  echo "PID:$pid"
  echo "ALIVE:$alive"
  echo "PS:$psinfo"
  [ -f "$donefile" ] && echo "DONE:$(cat "$donefile" 2>/dev/null)"
  echo "META:$(cat "$meta" 2>/dev/null)"
  if [ -n "$TARGET_ID" ] && [ -f "$logfile" ]; then
    echo "LOGS_START"
    tail -n "$TAIL_LINES" "$logfile" 2>/dev/null || true
    echo "LOGS_END"
  elif [ -f "$logfile" ]; then
    echo "LOGS_START"
    tail -n 5 "$logfile" 2>/dev/null || true
    echo "LOGS_END"
  fi
done
echo "=== PORTS ==="
(ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null || true) | head -n 30
`.trim();
}

/**
 * Build a shell script that kills a background process group cleanly by
 * processId or numeric PID (SIGTERM -> wait -> SIGKILL) and updates its state.
 */
export function buildKillProcessScript(target: string): string {
  const safeTarget = target.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const isNumericPid = /^\d+$/.test(target.trim());

  if (isNumericPid) {
    const pid = target.trim();
    return `
PID=${pid}
if kill -0 "$PID" 2>/dev/null; then
  PGID=$(ps -o pgid= -p "$PID" 2>/dev/null | tr -d '[:space:]')
  if [ -n "$PGID" ] && [ "$PGID" != "0" ] && [ "$PGID" != "1" ]; then
    kill -TERM -"$PGID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || true
  else
    kill -TERM "$PID" 2>/dev/null || true
  fi
  sleep 0.5
  if kill -0 "$PID" 2>/dev/null; then
    if [ -n "$PGID" ] && [ "$PGID" != "0" ] && [ "$PGID" != "1" ]; then
      kill -KILL -"$PGID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null || true
    else
      kill -KILL "$PID" 2>/dev/null || true
    fi
  fi
  echo "KILLED:$PID"
else
  echo "NOT_RUNNING:$PID"
fi
`.trim();
  }

  return `
PIDFILE="${ENTRY_PIDS_DIR}/${safeTarget}.pid"
if [ ! -f "$PIDFILE" ]; then
  echo "NOT_FOUND:${safeTarget}"
  exit 0
fi
PID=$(cat "$PIDFILE" 2>/dev/null | tr -d '[:space:]')
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
  PGID=$(ps -o pgid= -p "$PID" 2>/dev/null | tr -d '[:space:]')
  if [ -n "$PGID" ] && [ "$PGID" != "0" ] && [ "$PGID" != "1" ]; then
    kill -TERM -"$PGID" 2>/dev/null || kill -TERM "$PID" 2>/dev/null || true
  else
    kill -TERM "$PID" 2>/dev/null || true
  fi
  sleep 0.5
  if kill -0 "$PID" 2>/dev/null; then
    if [ -n "$PGID" ] && [ "$PGID" != "0" ] && [ "$PGID" != "1" ]; then
      kill -KILL -"$PGID" 2>/dev/null || kill -KILL "$PID" 2>/dev/null || true
    else
      kill -KILL "$PID" 2>/dev/null || true
    fi
  fi
  echo "KILLED:${safeTarget}:$PID"
else
  echo "ALREADY_EXITED:${safeTarget}:$PID"
fi
`.trim();
}
