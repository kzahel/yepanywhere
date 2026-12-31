import {
  antigravityCandidatePaths,
  describeAntigravityCandidate,
  describeAntigravityCandidateAsync,
} from "./antigravity-launch.js";
import { getCliInstallationService } from "../cli-installation-context.js";
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  processTreeSpawnOptions,
  signalProcessTree,
  terminateWindowsProcessTree,
} from "../../utils/processTree.js";
import { getLogger } from "../../logging/logger.js";
import { stripYaControlPlaneCredentials } from "./env-filter.js";
import { applyNoninteractiveDefaults } from "./noninteractive-env.js";
import {
  AntigravityVersionError,
  antigravityCliVersionRefusal,
  antigravityVersionRefusal,
  readAgyVersion,
} from "./antigravity-version.js";
import {
  AntigravityPermissionRequests,
  MAX_PENDING_PERMISSIONS,
  type JsonRpcId,
  type PermissionParams,
} from "./antigravity-permission-requests.js";
import {
  isElicitationRequest,
  type ElicitationParams,
} from "./antigravity-elicitation.js";

export interface AntigravityConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{
    value: string;
    name?: string;
    description?: string;
  }>;
}

export interface AntigravityUpdate {
  sessionUpdate: string;
  content?: { type?: string; text?: string } | unknown[];
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: Array<{ path: string }>;
  availableCommands?: Array<{
    name: string;
    description: string;
    input?: { hint?: string };
  }>;
  configOptions?: AntigravityConfigOption[];
}

export interface AntigravitySessionSetup {
  sessionId?: string;
  models?: {
    currentModelId: string;
    availableModels: Array<{ modelId: string; name: string }>;
  };
  modes?: {
    currentModeId: string;
    availableModes: Array<{ id: string; name?: string }>;
  };
  configOptions?: AntigravityConfigOption[];
}

/**
 * Physical conversation store that a concrete launched runtime command will
 * actually open, derived strictly from its actual launch arguments. `agy acp`
 * ignores `GEMINI_HOME` unless `--gemini-dir` is explicitly passed in `args`.
 */
export function antigravityRuntimeStoreDir(
  command: Pick<AntigravityRuntimeCommand, "args">,
): string {
  const flagIndex = command.args.indexOf("--gemini-dir");
  const explicitGeminiDir =
    flagIndex >= 0 ? command.args[flagIndex + 1] : undefined;
  return resolve(
    explicitGeminiDir || join(homedir(), ".gemini"),
    "antigravity-cli",
    "conversations",
  );
}

let configuredAntigravityRoutedHomeDir: string | undefined;

/** Configure YA's dedicated profile directory for AAR-routed Antigravity sessions. */
export function setAntigravityRoutedHomeDir(dir: string | undefined): void {
  configuredAntigravityRoutedHomeDir = dir ? resolve(dir) : undefined;
}

export function antigravityRoutedHomeDir(): string | undefined {
  return configuredAntigravityRoutedHomeDir;
}

export function antigravityRoutedSessionsDir(): string | undefined {
  return configuredAntigravityRoutedHomeDir
    ? resolve(
        configuredAntigravityRoutedHomeDir,
        "antigravity-cli",
        "conversations",
      )
    : undefined;
}

/**
 * All Antigravity conversation stores YA observes: direct plus AAR-routed when
 * configured. An explicit test override keeps its single store isolated.
 */
export function antigravityAllSessionsDirs(
  overrideSessionsDir?: string,
): string[] {
  if (overrideSessionsDir) return [overrideSessionsDir];
  const direct = antigravitySessionsDir();
  const routed = antigravityRoutedSessionsDir();
  return routed && routed !== direct ? [direct, routed] : [direct];
}

function stripAntigravityFlag(args: readonly string[], flag: string): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === flag) {
      i++;
      continue;
    }
    if (arg.startsWith(`${flag}=`)) continue;
    result.push(arg);
  }
  return result;
}

/**
 * Build per-session `agy acp` arguments and environment for an AAR-routed
 * launch, pinned to the verified physical routed store and session loopback
 * bridge endpoint. Clears ambient routing overrides from the child env.
 *
 * The profile's stand-in login is a file, so `agy` must read its login from
 * the profile and not from the operating system's credential store, which
 * holds the user's own Google login and is shared by every profile.
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` asks for that directly. `SSH_CONNECTION`
 * stays for releases that chose file storage only for an SSH session; since
 * `agy` 1.5.16 an SSH session on macOS uses an unlocked login Keychain.
 */
export function buildAntigravityRoutedLaunch(
  command: Pick<AntigravityRuntimeCommand, "args">,
  physicalScope: string,
  endpoint: string,
  launchEnvironment?: Record<string, string>,
): { args: string[]; env: Record<string, string | undefined> } | null {
  const canPin =
    basename(physicalScope) === "conversations" &&
    basename(dirname(physicalScope)) === "antigravity-cli";
  if (!canPin) return null;
  const physicalGeminiDir = dirname(dirname(physicalScope));
  const baseArgs = stripAntigravityFlag(
    stripAntigravityFlag(command.args, "--gemini-dir"),
    "--cloud_code_endpoint",
  );
  return {
    args: [
      ...baseArgs,
      "--cloud_code_endpoint",
      endpoint,
      "--gemini-dir",
      physicalGeminiDir,
    ],
    env: {
      ...launchEnvironment,
      GEMINI_HOME: physicalGeminiDir,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      CLOUD_CODE_URL: undefined,
      AGY_LLM_GATEWAY_URL: undefined,
      AGY_ACP_CCPA_PROJECT: undefined,
      GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
    },
  };
}

/**
 * Pin the concrete ACP launch arguments and environment to a verified physical
 * `conversations/` directory so a mutable symlink on `GEMINI_HOME` or `~/.gemini`
 * cannot redirect ACP to a different store between validation and `spawn()`.
 */
export function pinAntigravityLaunchToScope(
  command: Pick<AntigravityRuntimeCommand, "args">,
  physicalScope: string,
  launchEnvironment?: Record<string, string>,
): { args: string[]; env?: Record<string, string> } | null {
  const canPin =
    basename(physicalScope) === "conversations" &&
    basename(dirname(physicalScope)) === "antigravity-cli";
  if (!canPin) {
    // Reject rather than falling back to unpinned arguments when a symlink
    // below the profile directory resolves outside `<profile>/<store>/conversations`.
    return null;
  }
  const physicalGeminiDir = dirname(dirname(physicalScope));
  const args = [...command.args];
  const flagIndex = args.indexOf("--gemini-dir");
  if (flagIndex >= 0 && flagIndex + 1 < args.length) {
    args[flagIndex + 1] = physicalGeminiDir;
    return {
      args,
      env: { ...launchEnvironment, GEMINI_HOME: physicalGeminiDir },
    };
  }
  if (physicalGeminiDir !== resolve(homedir(), ".gemini")) {
    args.push("--gemini-dir", physicalGeminiDir);
    return {
      args,
      env: { ...launchEnvironment, GEMINI_HOME: physicalGeminiDir },
    };
  }
  return { args, env: launchEnvironment };
}

/** The direct store `ANTIGRAVITY_SESSIONS_DIR` names, for reads and launches. */
export function explicitAntigravitySessionsDir(): string | undefined {
  const explicit = process.env.ANTIGRAVITY_SESSIONS_DIR;
  return explicit ? resolve(explicit) : undefined;
}

/** The active runtime's native conversation store, derived from the exact
 * command and environment used to launch ACP. Without an installed runtime
 * this names the `agy` CLI store for the effective profile. */
export function antigravitySessionsDir(): string {
  const explicit = explicitAntigravitySessionsDir();
  if (explicit) return explicit;
  const command = resolveAntigravityRuntime();
  if (command) return antigravityRuntimeStoreDir(command);
  const geminiDir =
    process.env.CLOUD_CODE_URL && process.env.GEMINI_HOME
      ? process.env.GEMINI_HOME
      : join(homedir(), ".gemini");
  return resolve(geminiDir, "antigravity-cli", "conversations");
}

/** The `agy` store keeps each conversation's workspace and lineage here. */
export function antigravitySummariesPath(sessionsDir: string): string {
  return join(dirname(sessionsDir), "conversation_summaries.db");
}

/** How YA starts the `agy` CLI's ACP server (`agy acp`), which shares the
 * CLI's login and `antigravity-cli` store. */
export interface AntigravityRuntimeCommand {
  command: string;
  args: string[];
}

const RUNTIME_CACHE_TTL_MS = 2_000;
let runtimeCache:
  | { key: string; expiresAt: number; value: AntigravityRuntimeCommand | null }
  | undefined;

function runtimeCacheKey(explicit: string | undefined): string {
  return JSON.stringify([
    explicit ?? "",
    process.env.PATH ?? "",
    process.env.CLOUD_CODE_URL ?? "",
    process.env.GEMINI_HOME ?? "",
  ]);
}

/** Synchronous so the store path can be derived wherever it is needed. */
export function resolveAntigravityRuntime(): AntigravityRuntimeCommand | null {
  const explicit =
    process.env.ANTIGRAVITY_ACP_PATH ??
    getCliInstallationService()?.selectedPath("antigravity");
  const key = runtimeCacheKey(explicit);
  const now = Date.now();
  if (runtimeCache && runtimeCache.key === key && now < runtimeCache.expiresAt)
    return runtimeCache.value;
  let resolved: AntigravityRuntimeCommand | null = null;
  for (const candidate of antigravityCandidatePaths(explicit)) {
    const descriptor = describeAntigravityCandidate(candidate);
    if (!descriptor.error) {
      resolved = descriptor.launch;
      break;
    }
  }
  runtimeCache = {
    key,
    expiresAt: now + RUNTIME_CACHE_TTL_MS,
    value: resolved,
  };
  return resolved;
}

export async function findAntigravityRuntime(): Promise<AntigravityRuntimeCommand | null> {
  const explicit =
    process.env.ANTIGRAVITY_ACP_PATH ??
    getCliInstallationService()?.selectedPath("antigravity");
  const key = runtimeCacheKey(explicit);
  const now = Date.now();
  if (runtimeCache && runtimeCache.key === key && now < runtimeCache.expiresAt)
    return runtimeCache.value;
  let resolved: AntigravityRuntimeCommand | null = null;
  for (const candidate of antigravityCandidatePaths(explicit)) {
    const descriptor = await describeAntigravityCandidateAsync(candidate);
    if (!descriptor.error) {
      resolved = descriptor.launch;
      break;
    }
  }
  runtimeCache = {
    key,
    expiresAt: Date.now() + RUNTIME_CACHE_TTL_MS,
    value: resolved,
  };
  return resolved;
}

/** A JSON-RPC error response: the runtime is an ACP peer. */
class AcpErrorResponse extends Error {}

/** The runtime was still connected and had not answered in time. */
class AntigravityCallTimeout extends Error {}

/** `agy` never finished opening a session: its backend did not answer. */
export class AntigravityOpenStalled extends Error {}

/**
 * How long each launch may take to open a session. `agy` makes several
 * backend calls first and sets no deadline on them, so one unanswered call
 * hangs that process for good, while a new process usually opens in about a
 * second. The total stays under the 60 seconds a caller waits for a provider
 * session ID.
 */
const DEFAULT_OPEN_LIMITS_MS: readonly number[] = [
  5_000, 5_000, 10_000, 30_000,
];
let openLimitsMs = DEFAULT_OPEN_LIMITS_MS;

/** Test hook: override the per-launch limits; no argument restores them. */
export function setAntigravityOpenLimitsForTests(
  override: readonly number[] = DEFAULT_OPEN_LIMITS_MS,
): void {
  openLimitsMs = override;
}

// Loaded Windows hosts with Defender can push taskkill past 3 seconds.
// Leave ~1s of headroom inside the shared Stop verifier's five-second abort
// budget so the leader SIGKILL fallback can still settle.
const WINDOWS_STOP_TIMEOUT_MS = 4_000;

/** A request ID as JSON-RPC allows it. `agy` sends strings; YA sends numbers. */
const isJsonRpcId = (id: unknown): id is JsonRpcId =>
  typeof id === "string" ||
  (typeof id === "number" && Number.isFinite(id)) ||
  id === null;

/** The fields YA needs to put a permission request to its user. */
function isPermissionRequest(params: unknown): params is PermissionParams {
  if (!params || typeof params !== "object") return false;
  const { sessionId, toolCall, options } = params as Record<string, unknown>;
  return (
    typeof sessionId === "string" &&
    !!toolCall &&
    typeof toolCall === "object" &&
    typeof (toolCall as { toolCallId?: unknown }).toolCallId === "string" &&
    Array.isArray(options) &&
    options.every(
      (option) =>
        !!option &&
        typeof option.optionId === "string" &&
        typeof option.kind === "string",
    )
  );
}

/** Native ACP transport. No authenticate/logout calls or credential inspection.
 * The retained shared ACP SDK predates this agent's usage_update notifications.
 * Keep this bounded transport local instead of changing Grok's client.
 */
export class AntigravityRuntime {
  canAppendSystemPrompt = false;
  private child?: ChildProcess;
  private sequence = 0;
  // At most 32 concurrent requests; each leaves on reply, timeout or child exit.
  private pending = new Map<
    number,
    {
      method: string;
      resolve(value: unknown): void;
      reject(error: Error): void;
    }
  >();
  private exited: Promise<void> = Promise.resolve();
  private stopping?: Promise<void>;
  private windowsTreeTerminationPending = false;
  private stopped = false;
  // Aborted only by the owner's close(), never by an internal failure.
  private readonly cancelled = new AbortController();
  private versionProbe?: Promise<unknown>;
  // Requests from the runtime awaiting YA's answer; closed with the connection.
  private permissions = this.createPermissions();
  private launch?: Parameters<AntigravityRuntime["connect"]>;
  onUpdate?: (update: AntigravityUpdate, sessionId: string) => void;
  /** `signal` aborts when the request ends before YA answers it. */
  onPermission?: (
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  /** `signal` aborts when the elicitation ends before YA answers it. */
  onElicitation?: (
    params: ElicitationParams,
    signal: AbortSignal,
  ) => Promise<unknown>;

  /** When a frame last crossed the pipe either way (`Date.now()`). */
  lastActivityMs = 0;

  private createPermissions(): AntigravityPermissionRequests {
    return new AntigravityPermissionRequests(
      (id, reply) => {
        if (this.alive && !this.stopped)
          this.send({ jsonrpc: "2.0", id, ...reply });
      },
      () => this.onPermission,
      MAX_PENDING_PERMISSIONS,
      () => this.onElicitation,
    );
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
  /** The current process's exit; `openSession` may replace the process. */
  get closed(): Promise<void> {
    return this.exited;
  }
  get alive(): boolean {
    return (
      !!this.child?.pid &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  get ownsProcessTree(): boolean {
    return this.alive || this.windowsTreeTerminationPending;
  }

  async connect(
    command: string,
    cwd: string,
    args: string[] = [],
    launchEnvironment?: Record<string, string | undefined>,
  ): Promise<void> {
    if (this.child || this.stopped)
      throw new Error("Antigravity runtime is closed");
    this.launch = [command, cwd, args, launchEnvironment];
    const spawnEnv: NodeJS.ProcessEnv = {
      ...stripYaControlPlaneCredentials(process.env),
    };
    applyNoninteractiveDefaults(spawnEnv, launchEnvironment);
    if (launchEnvironment) {
      for (const [key, value] of Object.entries(launchEnvironment)) {
        if (value === undefined) delete spawnEnv[key];
        else spawnEnv[key] = value;
      }
    }
    this.child = spawn(command, args, {
      cwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      ...processTreeSpawnOptions,
      windowsHide: true,
    });
    const child = this.child;
    this.exited = new Promise<void>((done) => {
      child.once("close", () => {
        this.fail(new Error("Antigravity runtime closed"));
        done();
      });
    });
    child.once("error", (error) => this.fail(error));
    // A broken stdin (EPIPE after the agent exits) can arrive before "close";
    // report it as the same lost connection rather than a raw write error.
    child.stdin?.on("error", (error) =>
      this.fail(new Error("Antigravity runtime closed", { cause: error })),
    );
    // Drain native diagnostics without logging OAuth URLs or credential details.
    child.stderr?.resume();
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > 16 * 1024 * 1024) {
        this.fail(new Error("Antigravity protocol frame exceeds 16 MiB"));
        void this.shutdown().catch(() => {});
        return;
      }
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
        if (!line.trim()) continue;
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
          if (!message || typeof message !== "object" || Array.isArray(message))
            throw new Error("Expected a JSON-RPC object");
        } catch {
          this.fail(new Error("Invalid Antigravity protocol response"));
          void this.shutdown().catch(() => {});
          return;
        }
        try {
          this.receive(message);
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
          void this.shutdown().catch(() => {});
          return;
        }
      }
    });
    // Untrusted: a null, omitted or malformed result reports no version.
    let initialized:
      | {
          agentInfo?: { version?: unknown } | null;
          agentCapabilities?: {
            _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } };
          } | null;
        }
      | null
      | undefined;
    try {
      initialized = await this.call("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "yepanywhere", version: "1.0.0" },
        // Google owns tool execution, file access, and its existing configuration.
        // Advertise form elicitation so `ask_question` arrives as structured
        // `elicitation/create` requests rather than falling back to chat.
        clientCapabilities: {
          elicitation: { form: {} },
        },
      });
    } catch (error) {
      // `agy` before 1.5 has no `acp` subcommand, so it exits, stalls or
      // prints no protocol before `initialize`; its `--version` still names
      // it. A peer that answered, even with an error, keeps that error.
      if (this.cancelled.signal.aborted || error instanceof AcpErrorResponse)
        throw error;
      const probe = readAgyVersion(command, this.cancelled.signal);
      this.versionProbe = probe;
      const version = await probe;
      const refusal =
        version === undefined
          ? undefined
          : antigravityCliVersionRefusal(version);
      throw refusal ? new AntigravityVersionError(refusal) : error;
    }
    const refusal = antigravityVersionRefusal(initialized?.agentInfo?.version);
    if (refusal) throw new AntigravityVersionError(refusal);
    this.canAppendSystemPrompt =
      initialized?.agentCapabilities?._meta?.antigravity?.systemPrompt
        ?.append === true;
  }

  /**
   * Opens a session, replacing a process whose backend calls stall. Opening
   * sends no prompt, and the stalled process has exited before the next one
   * starts, so repeating it cannot repeat work.
   */
  async openSession(
    method: "session/new" | "session/resume",
    params: unknown,
  ): Promise<AntigravitySessionSetup> {
    // Stopping a process clears its handlers; the next one needs them.
    const { onUpdate, onPermission, onElicitation } = this;
    for (const [index, limitMs] of openLimitsMs.entries()) {
      try {
        return await this.call<AntigravitySessionSetup>(
          method,
          params,
          limitMs,
        );
      } catch (error) {
        if (!(error instanceof AntigravityCallTimeout)) throw error;
        getLogger().warn(
          { method, limitMs, attempt: index + 1, of: openLimitsMs.length },
          "Antigravity backend did not answer while opening a session",
        );
      }
      if (index + 1 === openLimitsMs.length) break;
      await this.shutdown();
      if (this.cancelled.signal.aborted)
        throw new Error("Antigravity runtime closed");
      this.child = undefined;
      this.stopping = undefined;
      this.stopped = false;
      this.permissions = this.createPermissions();
      Object.assign(this, { onUpdate, onPermission, onElicitation });
      await this.connect(...this.launch!);
    }
    throw new AntigravityOpenStalled(
      `Google's Antigravity service did not answer agy's ${method} after ${openLimitsMs.length} attempts; try again shortly`,
    );
  }

  private send(value: unknown): void {
    if (!this.alive || this.stopped)
      throw new Error("Antigravity runtime is unavailable");
    this.lastActivityMs = Date.now();
    this.child!.stdin!.write(`${JSON.stringify(value)}\n`);
  }

  private receive(message: Record<string, unknown>): void {
    this.lastActivityMs = Date.now();
    if (message.jsonrpc !== "2.0") {
      if (typeof message.method === "string" && isJsonRpcId(message.id))
        this.reject(message.id, -32600, "Invalid Request");
      return;
    }
    if (!("method" in message)) {
      // A response: only to a request YA issued, which carries a numeric ID.
      const id = message.id;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
      const pending = this.pending.get(id);
      if (!pending) return;
      // Exactly one of a result or a valid error answers a call. Neither
      // answers only `initialize`, whose missing version is then refused.
      const hasResult = "result" in message;
      const error = message.error as
        | { code?: unknown; message?: unknown; data?: { message?: unknown } }
        | undefined;
      const validError =
        !!error &&
        typeof error === "object" &&
        Number.isInteger(error.code) &&
        typeof error.message === "string";
      const hasError = "error" in message;
      if (hasResult && hasError) return;
      if (hasError && !validError) return;
      if (!hasResult && !hasError && pending.method !== "initialize") return;
      this.settle(id);
      if (validError) {
        const data = error!.data?.message;
        pending.reject(
          new AcpErrorResponse(
            (typeof data === "string" && data) ||
              (error!.message as string) ||
              "Antigravity request failed",
          ),
        );
      } else pending.resolve(message.result);
      return;
    }
    const isRequest = "id" in message;
    if (
      typeof message.method !== "string" ||
      (isRequest && !isJsonRpcId(message.id))
    ) {
      if (isRequest && isJsonRpcId(message.id))
        this.reject(message.id, -32600, "Invalid Request");
      return;
    }
    const params = message.params as Record<string, unknown> | undefined;
    if (!isRequest) {
      if (
        message.method === "session/update" &&
        params?.update &&
        typeof params.sessionId === "string"
      ) {
        const update = params.update as AntigravityUpdate;
        if (
          (update.sessionUpdate === "tool_call" ||
            update.sessionUpdate === "tool_call_update") &&
          typeof update.toolCallId === "string"
        )
          this.permissions.observeToolCall(
            params.sessionId,
            update.toolCallId,
            update.status,
          );
        this.onUpdate?.(params.update as AntigravityUpdate, params.sessionId);
      }
      return;
    }
    const id = message.id as JsonRpcId;
    if (message.method === "session/request_permission") {
      if (!isPermissionRequest(params))
        this.reject(id, -32602, "Invalid permission request");
      else this.permissions.receive(id, params);
    } else if (message.method === "elicitation/create") {
      if (!isElicitationRequest(params))
        this.reject(id, -32602, "Invalid elicitation request");
      else this.permissions.receiveElicitation(id, params);
    } else {
      this.reject(id, -32601, "Unsupported client method");
    }
  }

  private reject(id: JsonRpcId, code: number, message: string): void {
    if (this.alive && !this.stopped)
      this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async call<T = unknown>(
    method: string,
    params: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.pending.size >= 32)
      throw new Error("Too many Antigravity requests");
    const id = ++this.sequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, {
          method,
          resolve: (value) => resolve(value as T),
          reject,
        });
        if (method === "session/prompt") this.permissions.promptSent();
        if (timeoutMs > 0)
          timer = setTimeout(() => {
            this.settle(id);
            reject(
              new AntigravityCallTimeout(`Antigravity ${method} timed out`),
            );
            void this.shutdown().catch(() => {});
          }, timeoutMs);
        try {
          this.send({ jsonrpc: "2.0", id, method, params });
        } catch (error) {
          this.settle(id);
          reject(error);
        }
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Retires an outbound call synchronously, so a prompt stops counting as
   * outstanding before the next frame in the same write is handled.
   */
  private settle(id: number): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.method === "session/prompt") this.permissions.promptAnswered();
  }

  /**
   * `endingTurn` runs just before a turn's or command's result goes to YA:
   * it withdraws the requests raised during it, which an idle session
   * would hide. `turnEnded` runs once YA is idle and puts held requests to
   * the user.
   */
  endingTurn(): void {
    this.permissions.endingTurn();
  }
  turnEnded(): void {
    this.permissions.turnEnded();
  }

  /**
   * Cancels the session's prompt turn, then answers every pending
   * permission request on this connection as cancelled (see
   * AntigravityPermissionRequests).
   */
  cancel(sessionId: string): void {
    this.send({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId },
    });
    this.permissions.stop();
  }

  /** The connection is ending: outbound calls fail and inbound intake closes. */
  private fail(error: Error): void {
    this.permissions.close();
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  /** Stop the runtime, including a version probe in progress, and wait for both. */
  async close(): Promise<void> {
    this.cancelled.abort();
    try {
      await this.shutdown();
    } finally {
      await this.versionProbe;
    }
  }

  private shutdown(): Promise<void> {
    this.stopping ??= this.stopChild();
    return this.stopping;
  }

  private async stopChild(): Promise<void> {
    this.stopped = true;
    this.fail(new Error("Antigravity runtime closed"));
    const child = this.child;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    try {
      if (child && process.platform === "win32") {
        // Stop verification must wait for taskkill even after the leader exits.
        this.windowsTreeTerminationPending = this.alive;
        try {
          await terminateWindowsProcessTree(child, WINDOWS_STOP_TIMEOUT_MS);
        } catch (error) {
          // Best-effort fallback so a timed-out taskkill does not orphan the leader.
          try {
            child.kill("SIGKILL");
          } catch {
            // Leader may already have exited or be inaccessible.
          }
          throw error;
        }
      } else if (child) {
        signalProcessTree(child, "SIGTERM");
        escalation = setTimeout(
          () => signalProcessTree(child, "SIGKILL"),
          2_000,
        );
      }
      await this.exited;
      this.windowsTreeTerminationPending = false;
    } finally {
      clearTimeout(escalation);
      this.onUpdate = undefined;
      this.onPermission = undefined;
      this.onElicitation = undefined;
    }
  }
}
