import { Boxd } from "@boxd-sh/sdk";
import {
  observeAllocationScope,
  captureCreatedCandidate,
} from "./allocation-evidence.ts";
import type { ConnectOptions } from "../factory.ts";
import type { Sandbox } from "../interface.ts";
import {
  BOXD_DISK,
  BOXD_DISK_ROOT,
  BOXD_WORKING_DIRECTORY,
  isBoxdConfigured,
  LEGACY_BOXD_WORKING_DIRECTORY,
  resolveBoxdMachineSize,
} from "./config.ts";
import type { BoxdState } from "./state.ts";
import { BoxdSandbox } from "./sandbox.ts";
import {
  getBoxdMachineOrNull,
  isProtectedHostingMachine,
  assertNotProtectedHostingMachine,
  deleteVerifiedBoxdMachineOnce,
  inspectBoxdMachineByName,
  BoxdMachineNotFoundError,
} from "./machine-identity.ts";
import {
  captureVerifiedDeleteScope,
  proveVerifiedDeleteReceipt,
  proveLegacyDeletedBoxdReference,
} from "./delete-receipt.ts";
import { ensureBoxdMachineAgentReady } from "./recovery.ts";
import { configureBoxdIdlePolicy } from "./idle-policy.ts";
import { buildToolchainBootstrapScript } from "../toolchain.ts";

export class BoxdSizeVerificationError extends Error {
  constructor(
    public readonly machineId: string,
    public readonly requestedSize: string,
    public readonly actualVcpu: number | undefined,
    public readonly actualRamGib: number | undefined,
  ) {
    super(
      `Boxd machine ${machineId} booted with ${actualVcpu ?? "?"} vCPU / ${actualRamGib ?? "?"} GiB instead of requested ${requestedSize}`,
    );
    this.name = "BoxdSizeVerificationError";
  }
}

const BYTES_PER_GIB = 1024 * 1024 * 1024;

function machineMatchesSize(
  machine:
    | { resources?: { vcpu?: number; memoryBytes?: number } }
    | null
    | undefined,
  expected: ReturnType<typeof resolveBoxdMachineSize>,
): boolean {
  const actualVcpu = machine?.resources?.vcpu;
  const actualMemoryBytes = machine?.resources?.memoryBytes;
  if (typeof actualVcpu !== "number" || typeof actualMemoryBytes !== "number") {
    return false;
  }
  const actualRamGib = Math.round(actualMemoryBytes / BYTES_PER_GIB);
  return actualVcpu === expected.vcpu && actualRamGib === expected.ramGib;
}

/**
 * Always verifies that the booted/connected Boxd VM actually has the exact
 * requested size class (`1x4`, `2x8`, or `4x16`). Per Boxd docs:
 * - Restoring from a snapshot inherits the source snapshot's size and refuses
 *   size overrides at create time.
 * - Existing machines keep their previous size when a project changes size.
 * - Org defaults (often `2x8`) can differ from the plan's requested `1x4`.
 *
 * When a mismatch is detected on a running VM, resizes in place (`machines.resize`),
 * waits for readiness, re-fetches `machines.get()`, and verifies the live spec.
 */
async function verifyAndEnforceBoxdMachineSize(
  client: Boxd,
  machine: Awaited<ReturnType<Boxd["machines"]["get"]>>,
  options?: ConnectOptions,
): Promise<Awaited<ReturnType<Boxd["machines"]["get"]>>> {
  if (!options?.boxdSize && options?.vcpus === undefined) {
    return machine;
  }
  const expected = resolveBoxdMachineSize(options.boxdSize ?? options.vcpus);

  if (machineMatchesSize(machine, expected)) {
    return machine;
  }

  // Re-fetch authoritative machine info first (create() responses can lag on resources)
  const fresh = await client.machines.get(machine.id).catch(() => machine);
  assertNotProtectedHostingMachine(fresh.id);
  if (machineMatchesSize(fresh, expected)) {
    return fresh;
  }

  if (typeof client.machines.resize === "function") {
    console.warn(
      `[boxd] Machine ${machine.id} (${machine.name}) size mismatch (actual=${fresh.resources?.vcpu ?? "?"}x${fresh.resources?.memoryBytes ? Math.round(fresh.resources.memoryBytes / BYTES_PER_GIB) : "?"}, requested=${expected.id}). Resizing to ${expected.vcpu} vCPU / ${expected.memory}.`,
    );
    await client.machines.resize(machine.id, {
      vcpu: expected.vcpu,
      memory: expected.memory,
    });
    await client.machines.waitUntilReady(machine.id, { timeout: 60_000 });
    const verified = await client.machines.get(machine.id);
    assertNotProtectedHostingMachine(verified.id);
    if (machineMatchesSize(verified, expected)) {
      return verified;
    }
    throw new BoxdSizeVerificationError(
      machine.id,
      expected.id,
      verified.resources?.vcpu,
      verified.resources?.memoryBytes
        ? Math.round(verified.resources.memoryBytes / BYTES_PER_GIB)
        : undefined,
    );
  }

  return fresh;
}

async function createBoxdMachine(
  client: Boxd,
  name: string,
  options?: ConnectOptions,
) {
  if (options?.fromSnapshot) {
    try {
      return await client.machines.create({
        name,
        fromSnapshot: options.fromSnapshot,
        isolated: true,
        config: {
          autoSuspendTimeout: options.autoSuspendSeconds ?? 180,
          autoDestroyTimeout: 0,
          ssh: true,
        },
      });
    } catch (error) {
      console.warn(
        `[boxd] Failed to restore machine ${name} from snapshot ${options.fromSnapshot}; booting fresh VM:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  const size = resolveBoxdMachineSize(options?.boxdSize ?? options?.vcpus);
  return client.machines.create({
    name,
    // Omit `image` by default so Boxd boots its full Linux VM with systemd
    // (/sbin/init as PID 1) and boxd-agentd. Passing a bare OCI image like
    // "ubuntu:24.04" runs every `exec` as PID 1 in an ephemeral PID namespace,
    // causing the kernel to SIGKILL all backgrounded dev servers on exec exit.
    ...(options?.image ? { image: options.image } : {}),
    isolated: true,
    restartPolicy: "never",
    config: {
      vcpu: size.vcpu,
      memory: size.memory,
      disk: BOXD_DISK,
      autoSuspendTimeout: options?.autoSuspendSeconds ?? 180,
      autoDestroyTimeout: 0,
      ssh: true,
    },
  });
}

function shellEscape(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Wraps a git command so credentials travel via a short-lived, mode-0700
 * `GIT_ASKPASS` helper (cleaned up by an `EXIT` trap) rather than appearing
 * inside CLI URL arguments (`git clone https://x-access-token:...@...`) or
 * persisted `.git/config` remotes.
 */
function wrapWithGitAskPass(gitCommand: string, token: string): string {
  const b64Token = Buffer.from(token, "utf8").toString("base64");
  const askPassVar =
    'ASKPASS_SCRIPT="$(umask 077 && mktemp /tmp/.entry_git_askpass_XXXXXX.sh)"';
  const registerTrap = "trap 'rm -f \"$ASKPASS_SCRIPT\"' EXIT INT TERM";
  const writeHelper = [
    "(umask 077 && cat > \"$ASKPASS_SCRIPT\" <<'EOF_ASKPASS'",
    "#!/bin/sh",
    'case "$1" in',
    '  *Username*|*username*) printf "%s\\n" "x-access-token" ;;',
    `  *) printf "%s" ${shellEscape(b64Token)} | base64 -d ;;`,
    "esac",
    "EOF_ASKPASS",
    ")",
    'chmod 700 "$ASKPASS_SCRIPT"',
  ].join("\n");
  return [
    askPassVar,
    registerTrap,
    writeHelper,
    `GIT_TERMINAL_PROMPT=0 GIT_ASKPASS="$ASKPASS_SCRIPT" ${gitCommand}`,
    "gitExit=$?",
    'rm -f "$ASKPASS_SCRIPT"',
    "(exit $gitExit)",
  ].join("\n");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function bootstrapWorkspace(
  sandbox: BoxdSandbox,
  state: BoxdState,
  options?: ConnectOptions,
): Promise<void> {
  const workDir = sandbox.workingDirectory || BOXD_WORKING_DIRECTORY;
  const parentDir =
    workDir.slice(0, workDir.lastIndexOf("/")) || BOXD_DISK_ROOT;

  // Ensure the target workspace directory exists before any command uses it as
  // cwd (prevents `can't cd` on fresh, resumed, or lazy-started VMs).
  await sandbox.exec(`mkdir -p ${shellEscape(workDir)}`, "/tmp", 15_000);

  // Automatic one-time migration from legacy `/var/tmp/entry/workspace` into
  // `/home/boxd/workspace` when an older VM wakes up after the move.
  if (workDir !== LEGACY_BOXD_WORKING_DIRECTORY) {
    const migrateCmd =
      `if [ -d ${shellEscape(LEGACY_BOXD_WORKING_DIRECTORY)} ] && ` +
      `[ -n "$(ls -A ${shellEscape(LEGACY_BOXD_WORKING_DIRECTORY)} 2>/dev/null)" ] && ` +
      `[ -z "$(ls -A ${shellEscape(workDir)} 2>/dev/null)" ]; then ` +
      `cp -a ${shellEscape(LEGACY_BOXD_WORKING_DIRECTORY)}/. ${shellEscape(workDir)}/ 2>/dev/null || true; ` +
      `fi`;
    await sandbox.exec(migrateCmd, "/tmp", 30_000).catch(() => undefined);
  }

  if (options?.skipGitWorkspaceBootstrap) {
    // Launch CLI toolchain bootstrap detached in the background so the
    // sandbox becomes ready immediately instead of blocking 30-60s on apt-get.
    const bgCmd = `nohup sh -c ${shellQuote(buildToolchainBootstrapScript())} >/tmp/entry-toolchain-bootstrap.log 2>&1 </dev/null &`;
    await sandbox.exec(bgCmd, workDir, 5_000).catch(() => undefined);
    return;
  }

  const source = state.source;
  const git = "git";

  // Probe order: boxd machines run as ROOT with no sudo binary, so the
  // plain apt-get path is the one that works (verified against the live
  // boxd API); sudo -n stays as the fallback for non-root images.
  const hasGit = await sandbox.exec("command -v git", "/tmp", 30_000);
  if (!hasGit.success) {
    const installPlain = await sandbox.exec(
      "apt-get update -qq && apt-get install -y -qq git",
      "/tmp",
      300_000,
    );
    if (!installPlain.success) {
      const installSudo = await sandbox.exec(
        "sudo -n apt-get update -qq && sudo -n apt-get install -y -qq git",
        "/tmp",
        300_000,
      );
      if (!installSudo.success) {
        throw new Error(
          "Failed to initialize workspace: git is not installed on the boxd " +
            "machine and could not be installed (no root/sudo access). " +
            "Install git in the machine image or grant the runtime user " +
            "package access.",
        );
      }
    }
    const verify = await sandbox.exec("command -v git", "/tmp", 30_000);
    if (!verify.success) {
      throw new Error(
        "Failed to initialize workspace: git still missing after install attempt",
      );
    }
  }

  if (source?.repo) {
    // Do not send a compound if/then/else shell program to the provider. The
    // boxd command runner has historically parsed that form inconsistently,
    // producing `/bin/sh: then: unexpected` and wedging reconnects. Probe the
    // directory first, then issue one simple command per branch.
    const hasRepository = await sandbox.exec(
      `test -d ${shellEscape(`${workDir}/.git`)}`,
      "/tmp",
      30_000,
    );
    const branch = source.branch
      ? ` --branch ${shellEscape(source.branch)}`
      : "";
    if (hasRepository.success) {
      if (options?.githubToken) {
        const cleanRemoteCmd = `${git} -C ${shellEscape(workDir)} remote set-url origin ${shellEscape(source.repo)}`;
        await sandbox.exec(cleanRemoteCmd, workDir, 30_000);
        const fetchCmd =
          `${git} -C ${shellEscape(workDir)} fetch --all --prune` +
          (source.branch
            ? ` && ${git} -C ${shellEscape(workDir)} checkout ${shellEscape(source.branch)}`
            : "");
        const fetchRes = await sandbox.exec(
          wrapWithGitAskPass(fetchCmd, options.githubToken),
          workDir,
          60_000,
        );
        if (!fetchRes.success) {
          console.warn("[boxd] Workspace git fetch warning:", fetchRes.stderr);
        }
      }
    } else {
      const prepCmd = `mkdir -p ${shellEscape(parentDir)} && rm -rf ${shellEscape(workDir)}`;
      await sandbox.exec(prepCmd, "/tmp", 15_000);
      const cloneCmd = `${git} clone${branch} ${shellEscape(source.repo)} ${shellEscape(workDir)}`;
      const command = options?.githubToken
        ? wrapWithGitAskPass(cloneCmd, options.githubToken)
        : cloneCmd;
      let result = await sandbox.exec(command, "/tmp", 180_000);
      if (
        !result.success &&
        source.branch &&
        /remote branch .* not found/i.test(result.stderr)
      ) {
        // Imported public repos often use `master` or another default branch
        // while the UI/session defaulted to `main`. Retry without `--branch`
        // so git checks out the repository's actual HEAD.
        await sandbox.exec(prepCmd, "/tmp", 15_000);
        const fallbackCloneCmd = `${git} clone ${shellEscape(source.repo)} ${shellEscape(workDir)}`;
        const fallbackCommand = options?.githubToken
          ? wrapWithGitAskPass(fallbackCloneCmd, options.githubToken)
          : fallbackCloneCmd;
        result = await sandbox.exec(fallbackCommand, "/tmp", 180_000);
      }
      if (!result.success) {
        throw new Error(`Failed to prepare workspace: ${result.stderr.trim()}`);
      }
    }

    if (source.newBranch) {
      const checkout = await sandbox.exec(
        `git checkout -B ${shellEscape(source.newBranch)}`,
        workDir,
        30_000,
      );
      if (!checkout.success) {
        throw new Error(`Failed to create branch: ${checkout.stderr.trim()}`);
      }
    }
  } else {
    const result = await sandbox.exec(
      `mkdir -p ${shellEscape(workDir)} && (test -d ${shellEscape(`${workDir}/.git`)} || git init ${shellEscape(workDir)})`,
      "/tmp",
      30_000,
    );
    if (!result.success) {
      throw new Error(
        `Failed to initialize workspace: ${result.stderr.trim()}`,
      );
    }
  }

  if (options?.gitUser) {
    const result = await sandbox.exec(
      `git config user.name ${shellEscape(options.gitUser.name)} && ` +
        `git config user.email ${shellEscape(options.gitUser.email)}`,
      workDir,
      30_000,
    );
    if (!result.success) {
      throw new Error(
        `Failed to configure git identity: ${result.stderr.trim()}`,
      );
    }
  }

  // Launch CLI toolchain bootstrap (jq, rg, tmux, curl, python3, gh, vercel)
  // detached in the background so sandbox startup is not blocked by apt-get.
  const bgCmd = `nohup sh -c ${shellQuote(buildToolchainBootstrapScript())} >/tmp/entry-toolchain-bootstrap.log 2>&1 </dev/null &`;
  await sandbox.exec(bgCmd, workDir, 5_000).catch(() => undefined);
}

let cachedBoxdClient: Boxd | null = null;
let cachedBoxdClientKey: string | null = null;
let cachedBoxdAllocationClient: Boxd | null = null;
let cachedBoxdAllocationClientKey: string | null = null;

/**
 * Reuses a single `Boxd` client (and its cached 1-hour JWT + HTTP/2 gRPC
 * channel) across all sandbox operations in this worker instead of creating a
 * new `new Boxd()` per call and hitting Boxd's 30 token-exchanges / 60s limit.
 */
function getSharedBoxdClient(singleDispatch = false): Boxd {
  const key = [
    process.env.BOXD_API_KEY ?? "",
    process.env.BOXD_TOKEN ?? "",
    process.env.BOXD_BASE_URL ?? "",
    process.env.BOXD_API_URL ?? "",
  ].join("\0");
  // Pinned SDK retries connection failures by default. An admitted create
  // must have one dispatch boundary even if the server returns UNAVAILABLE.
  // Keep a separate shared transport so ordinary read/reconnect retry
  // behavior and credential pooling do not change.
  if (singleDispatch) {
    if (!cachedBoxdAllocationClient || cachedBoxdAllocationClientKey !== key) {
      cachedBoxdAllocationClient = new Boxd({ maxRetries: 0 });
      cachedBoxdAllocationClientKey = key;
    }
    return cachedBoxdAllocationClient;
  }
  if (!cachedBoxdClient || cachedBoxdClientKey !== key) {
    cachedBoxdClient = new Boxd();
    cachedBoxdClientKey = key;
  }
  return cachedBoxdClient;
}

export async function connectBoxd(
  state: BoxdState,
  options?: ConnectOptions,
): Promise<Sandbox> {
  if (state.machineId) assertNotProtectedHostingMachine(state.machineId);
  if (!isBoxdConfigured())
    throw new Error("boxd is not configured: set BOXD_API_KEY or BOXD_TOKEN");
  const client = getSharedBoxdClient();
  // Limit no-retry transport to the admitted create boundary. Discovery,
  // readiness, setup, and the returned sandbox retain normal SDK retries.
  const allocationClient = options?.boxdAllocationEvidence
    ? getSharedBoxdClient(true)
    : client;
  // Older sessions may have a durable machineId but no machineName because
  // they were created before deterministic naming was persisted. Resolve the
  // machine by id first and recover its provider name instead of forcing the
  // user into a manual reprovision flow.
  let name = state.machineName;
  let machine = state.machineId
    ? await getBoxdMachineOrNull(client, state.machineId)
    : name
      ? await getBoxdMachineOrNull(client, name)
      : null;

  if (machine) assertNotProtectedHostingMachine(machine.id);
  if (!machine && state.machineId)
    throw new BoxdMachineNotFoundError(state.machineId);
  if (!name && machine?.name) {
    name = machine.name;
  }
  if (!name || /^entry-undefined(?:-|$)/.test(name)) {
    throw new Error(
      "boxd workspace is missing a stable machine name; reprovision the session",
    );
  }

  // A new admitted allocation must come from its actual create receipt.
  // A name-only lookup (including an orphan from a prior ambiguous create)
  // cannot confer ownership. Refuse before any wake, resize or setup.
  // Existing machine-ID reconnects have their own non-allocation path.
  if (machine && options?.boxdAllocationEvidence)
    throw new Error(
      "Admitted Boxd allocation found an existing machine; verified recovery required",
    );

  const exact = options?.boxdExistingIdentity;
  if (
    exact &&
    (!machine ||
      state.machineId !== exact.machineId ||
      state.machineName !== exact.machineName ||
      machine.id !== exact.machineId ||
      machine.name !== exact.machineName ||
      machine.resources?.vcpu !== exact.allocatedVcpus ||
      options?.createIfMissing === true ||
      options?.boxdAllocationEvidence ||
      !options?.lightweight)
  ) {
    throw new Error(
      "Boxd existing machine identity or allocated size changed; verified recovery required",
    );
  }

  const isLightweight = Boolean(options?.lightweight);
  // Passive status inspection must not wake, boot, or wait for a VM.
  if (options?.resume === false && machine?.status !== "running") {
    throw new Error("Boxd sandbox is not running");
  }

  if (!machine) {
    if (state.machineId || isLightweight || options?.createIfMissing !== true) {
      throw new BoxdMachineNotFoundError(state.machineId ?? name);
    }
    // This receipt covers exactly one actual create dispatch. Snapshot
    // fallback can dispatch a second create and is not eligible here.
    if (options?.boxdAllocationEvidence) {
      if (options.fromSnapshot)
        throw new Error("Admitted Boxd snapshot create is not supported");
      const scope = await observeAllocationScope(
        allocationClient,
        process.env.BOXD_BASE_URL ?? process.env.BOXD_API_URL,
      );
      await options.boxdAllocationEvidence.beforeCreate(scope);
    }
    let createdDirectly = false;
    try {
      machine = await createBoxdMachine(allocationClient, name, options);
      createdDirectly = true;
    } catch (error) {
      // A durable receipt cannot prove that a name collision belongs to
      // this dispatch. Preserve uncertainty rather than attaching to it.
      if (options?.boxdAllocationEvidence) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (!message.toLowerCase().includes("already taken")) throw error;
      machine = await getBoxdMachineOrNull(client, name);
      if (!machine) {
        const machines = await client.machines.list();
        machine = machines.find((candidate) => candidate.name === name) ?? null;
      }
      if (!machine) throw error;
    }
    // Provider create responses and collision fallback may identify a
    // different physical machine. Never attach the configured hosting VM,
    // including before publishing an allocation receipt or setup.
    assertNotProtectedHostingMachine(machine.id);
    // A name collision or preexisting machine is NOT a successful creation
    // receipt. A failed receipt write must stop setup, not trigger fallback.
    if (createdDirectly && options?.boxdAllocationEvidence)
      await options.boxdAllocationEvidence.afterCreate(
        captureCreatedCandidate(machine),
      );
  } else {
    const ignoreAlreadyRunning = (err: unknown) => {
      const m = err instanceof Error ? err.message.toLowerCase() : "";
      if (!m.includes("is running") && !m.includes("already running")) {
        throw err;
      }
    };
    if (
      (exact || options?.boxdBeforeExistingWake) &&
      ["stopped", "hibernated", "suspended"].includes(machine.status)
    ) {
      if (!options?.boxdBeforeExistingWake)
        throw new Error(
          "Boxd existing machine wake has no fresh admission check",
        );
      await options.boxdBeforeExistingWake({
        machineId: machine.id,
        machineName: machine.name,
        allocatedVcpus: machine.resources?.vcpu ?? null,
      });
    }
    if (machine.status === "stopped") {
      await client.machines.start(machine.id).catch(ignoreAlreadyRunning);
    } else if (machine.status === "hibernated") {
      await client.machines.wake(machine.id).catch(ignoreAlreadyRunning);
    } else if (machine.status === "suspended") {
      await client.machines.resume(machine.id).catch(ignoreAlreadyRunning);
    }
  }

  // Fast path for already-running VMs on lightweight UI routes (/files, /diff,
  // /dev-server polling): return a sandbox handle immediately without running
  // blocking `exec(["true"])` readiness probes, proxy syncs, or spawning a
  // background apt-get/toolchain bootstrap on every poll.
  if (isLightweight && machine.status === "running") {
    const baseDomain = machine.access?.domain || "boxd.sh";
    const isLegacyContainerImage =
      typeof machine.imageRef === "string" &&
      /^ubuntu:/i.test(machine.imageRef);
    const passiveProxyDomains = new Map<number, string>();
    if (options?.resume === false) {
      const routes = await client.machines.proxies
        .list(machine.id)
        .catch(() => []);
      for (const route of routes) {
        if (typeof route.port !== "number" || !route.domain) continue;
        // Prefer the normal per-port domain over the default/custom route.
        if (
          !passiveProxyDomains.has(route.port) ||
          route.name === `p${route.port}`
        )
          passiveProxyDomains.set(route.port, route.domain);
      }
    }
    return new BoxdSandbox(
      client,
      machine.id,
      machine.name,
      options,
      baseDomain,
      new Set<number>(),
      isLegacyContainerImage,
      passiveProxyDomains,
      machine.resources?.vcpu ?? state.allocatedVcpus,
    );
  }

  if (!isLightweight) {
    // Provider network-idle suspension/hibernation is only a fallback
    // cost control. Entry retains its verified archive-and-delete lifecycle.
    // Configure before the guest readiness probe, preserving the existing
    // fallback even when a boot or resume fails.
    await configureBoxdIdlePolicy(
      client.machines,
      machine,
      {
        suspendAfter: options?.autoSuspendSeconds ?? 180,
        hibernateAfter: options?.autoHibernateSeconds ?? 600,
      },
      (message) => console.warn(message),
    );
  }

  const wasAlreadyRunning = machine.status === "running";
  if (!wasAlreadyRunning) {
    await client.machines.waitUntilReady(machine.id, {
      timeout: isLightweight ? 25_000 : 60_000,
    });
  }

  if (isLightweight) {
    const baseDomain = machine.access?.domain || "boxd.sh";
    const isLegacyContainerImage =
      typeof machine.imageRef === "string" &&
      /^ubuntu:/i.test(machine.imageRef);
    return new BoxdSandbox(
      client,
      machine.id,
      machine.name,
      options,
      baseDomain,
      new Set<number>(),
      isLegacyContainerImage,
      undefined,
      machine.resources?.vcpu ?? state.allocatedVcpus,
    );
  }

  const targetWorkDir = options?.workingDirectory ?? BOXD_WORKING_DIRECTORY;

  // Verify the VM guest agent actually answers RPCs before continuing.
  // A zombie Boxd VM can report status === "running" while its guest agent is
  // unreachable; recover via reboot -> stop+start -> delete+reprovision.
  const recovery = await ensureBoxdMachineAgentReady(machine, {
    execProbe: async (machineId) => {
      await client.machines.exec(machineId, {
        command: ["mkdir", "-p", targetWorkDir],
        timeout: 12_000,
      });
    },
    reboot: async (machineId) => {
      await client.machines.reboot(machineId);
    },
    stop: async (machineId) => {
      await client.machines.stop(machineId);
    },
    start: async (machineId) => {
      await client.machines.start(machineId);
    },
    waitUntilReady: async (machineId, timeoutMs) => {
      await client.machines.waitUntilReady(machineId, { timeout: timeoutMs });
    },
    deleteMachine: async () => {
      throw new Error("Unverified Boxd deletion disabled");
    },
    createReplacement: async () => {
      throw new Error("Unverified Boxd replacement disabled");
    },
    preserveDisk: true,
    onWarn: (msg) => console.warn(msg),
  });
  machine = recovery.machine;
  assertNotProtectedHostingMachine(machine.id);

  // Always verify that the booted/reconnected Boxd VM matches the exact requested
  // size class (1x4 / 2x8 / 4x16); auto-resize and re-verify if mismatched.
  machine = await verifyAndEnforceBoxdMachineSize(client, machine, options);
  assertNotProtectedHostingMachine(machine.id);

  await client.machines
    .setBotProtection(machine.id, false)
    .catch(() => undefined);

  const targetPorts = Array.from(
    new Set(
      options?.ports && options.ports.length > 0
        ? options.ports
        : [3000, 5173, 4321, 8000, 8888],
    ),
  );
  const proxyPorts = new Set<number>();
  try {
    const existingProxies = await client.machines.proxies.list(machine.id);
    const byName = new Map(
      existingProxies
        .filter(
          (proxy): proxy is typeof proxy & { name: string } =>
            typeof proxy.name === "string" && proxy.name.length > 0,
        )
        .map((proxy) => [proxy.name, proxy]),
    );
    await Promise.all(
      targetPorts.map(async (port) => {
        const routeName = `p${port}`;
        const existing = byName.get(routeName);
        if (!existing) {
          await client.machines.proxies.create(machine.id, routeName, port);
        } else if (existing.port !== port) {
          await client.machines.proxies.setPort(machine.id, port, {
            name: routeName,
          });
        }
        proxyPorts.add(port);
      }),
    );
  } catch {
    // Named proxies are best-effort; BoxdSandbox.domain falls back to the machine's default HTTPS route.
  }

  const baseDomain = machine.access?.domain || "boxd.sh";
  const isLegacyContainerImage =
    typeof machine.imageRef === "string" && /^ubuntu:/i.test(machine.imageRef);
  const sandbox = new BoxdSandbox(
    client,
    machine.id,
    machine.name,
    options,
    baseDomain,
    proxyPorts,
    isLegacyContainerImage,
    undefined,
    machine.resources?.vcpu ?? state.allocatedVcpus,
  );
  await bootstrapWorkspace(sandbox, state, options);
  return sandbox;
}

export async function listAllBoxdMachines(): Promise<
  Array<{
    id: string;
    name: string;
    status: string;
    createdAt?: string;
    vcpu?: number;
    memoryMb?: number;
    diskGb?: number;
  }>
> {
  const client = getSharedBoxdClient();
  const machines = await client.machines.list();
  return machines.map((m) => {
    return {
      id: m.id,
      name: m.name,
      status: m.status,
      createdAt: m.createdAt ? String(m.createdAt) : undefined,
      vcpu: m.resources?.vcpu,
      memoryMb:
        typeof m.resources?.memoryBytes === "number"
          ? m.resources.memoryBytes / 1024 ** 2
          : undefined,
      diskGb:
        typeof m.resources?.diskBytes === "number"
          ? m.resources.diskBytes / 1024 ** 3
          : undefined,
    };
  });
}

export async function deleteBoxdMachine(machineId: string): Promise<void> {
  assertNotProtectedHostingMachine(machineId);
  const client = getSharedBoxdClient();
  // SDK also accepts provider names for some identifiers; when a host is
  // configured, resolve and guard the immutable ID rather than guessing.
  if (process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim()) {
    const machine = await client.machines.get(machineId);
    if (!machine.id) throw new Error("Boxd machine identity unverified");
    assertNotProtectedHostingMachine(machine.id);
    await client.machines.delete(machine.id);
    return;
  }
  await client.machines.delete(machineId);
}

export async function listAllBoxdSnapshots(): Promise<
  Array<{
    id: string;
    name: string;
    status: string;
    sizeBytes?: number;
    createdAt?: string;
  }>
> {
  const client = getSharedBoxdClient();
  const snapshots = await client.snapshots.list();
  return snapshots.map((s) => {
    const raw = s as unknown as {
      sizeBytes?: number;
      size_bytes?: number;
      size?: number;
    };
    return {
      id: s.id,
      name: s.name,
      status: s.status,
      sizeBytes: raw.sizeBytes ?? raw.size_bytes ?? raw.size,
      createdAt: s.createdAt ? String(s.createdAt) : undefined,
    };
  });
}

export async function deleteBoxdSnapshot(nameOrId: string): Promise<void> {
  const client = getSharedBoxdClient();
  await client.snapshots.delete(nameOrId);
}

export async function deleteAllBoxdMachines(): Promise<{
  deletedCount: number;
  remainingCount: number;
}> {
  const client = getSharedBoxdClient();
  const machines = await client.machines.list();
  let deletedCount = 0;
  for (const m of machines) {
    if (isProtectedHostingMachine(m.id)) continue;
    try {
      await client.machines.delete(m.id);
      deletedCount++;
    } catch (err) {
      console.warn(`[boxd] Failed to delete machine ${m.id}:`, err);
    }
  }
  const remaining = await client.machines.list().catch(() => []);
  return {
    deletedCount,
    remainingCount: remaining.length,
  };
}

/** Server-only support diagnostic; never allocates, resumes or deletes. */
export async function inspectExistingBoxdMachine(name: string) {
  return inspectBoxdMachineByName(getSharedBoxdClient(), name);
}

/** Capture the positive provider scope and use that exact no-retry client for
 * the single DELETE after the caller has persisted the durable receipt. */
export async function prepareVerifiedExistingBoxdDeletion(machineId: string) {
  assertNotProtectedHostingMachine(machineId);
  const endpoint = process.env.BOXD_BASE_URL ?? process.env.BOXD_API_URL;
  const client = getSharedBoxdClient(true);
  const scope = await captureVerifiedDeleteScope(client, endpoint, machineId);
  return {
    scope,
    deleteAndConfirm: () => deleteVerifiedBoxdMachineOnce(client, machineId),
  };
}
export async function confirmVerifiedExistingBoxdDeletion(
  marker: string,
  machineId: string,
) {
  const endpoint = process.env.BOXD_BASE_URL ?? process.env.BOXD_API_URL;
  return proveVerifiedDeleteReceipt(
    getSharedBoxdClient(true),
    endpoint,
    marker,
    machineId,
  );
}

export async function confirmLegacyDeletedBoxdReference(exact: {
  machineId: string;
  machineName: string;
  since: number;
}) {
  const endpoint = process.env.BOXD_BASE_URL ?? process.env.BOXD_API_URL;
  return proveLegacyDeletedBoxdReference(
    getSharedBoxdClient(true),
    endpoint,
    process.env.ENTRY_BOXD_BILLING_ORG_ID?.trim(),
    process.env.ENTRY_HOSTING_BOXD_MACHINE_ID?.trim(),
    exact,
  );
}
