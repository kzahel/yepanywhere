/**
 * Live controls and catalog metadata for the pi RPC provider: launch-time
 * instruction delivery, thinking level changes, command inventory, context
 * usage, and model metadata. pi.ts owns the process and turn loop and wires
 * these in; see topics/pi-provider.md.
 */
import { randomUUID } from "node:crypto";
import {
  type ContextBreakdown,
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  type ModelInfo,
  type SlashCommand,
} from "@yep-anywhere/shared";
import type { SDKMessage } from "../types.js";
import { PI_EFFORT_RETRY_COMMAND } from "./pi-effort-retry.js";
import type { PiRpcClient } from "./pi-rpc-client.js";
import { PI_USER_TURN_COMMAND } from "./pi-user-turns.js";
import type { StartSessionOptions } from "./types.js";

/** Subset of pi's `Model` read from get_available_models / get_state. */
export interface PiModel {
  provider: string;
  id: string;
  name?: string;
  /** Absent or `chat` for a chat model; image and classifier models differ. */
  type?: string;
  reasoning?: boolean;
  /** pi level → provider value; `null` marks a level unsupported. */
  thinkingLevelMap?: Record<string, unknown>;
  input?: unknown[];
  contextWindow?: number;
  maxTokens?: number;
}

/** Subset of pi's `RpcSessionState` we read from get_state. */
export interface PiSessionState {
  sessionId: string;
  sessionFile?: string;
  isStreaming?: boolean;
  model?: PiModel | null;
  /** pi's active thinking level (`off`, `minimal`, … `max`). */
  thinkingLevel?: string;
}

function isPositiveCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The YA effort levels a reasoning pi model accepts, by pi's own rule
 * (`getSupportedThinkingLevels` in pi-ai): a level mapped to `null` is
 * unsupported, and `xhigh`/`max` exist only when the model maps them.
 */
function piModelEffortLevels(model: PiModel): EffortLevel[] {
  return EFFORT_LEVEL_ORDER.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

/** pi chat models as YA's picker reads them; non-chat models cannot run turns. */
export function mapPiModels(models: PiModel[]): ModelInfo[] {
  return models
    .filter((model) => model.type === undefined || model.type === "chat")
    .map((model) => {
      const id = `${model.provider}/${model.id}`;
      const input = Array.isArray(model.input)
        ? model.input.filter((item): item is string => typeof item === "string")
        : undefined;
      const levels =
        model.reasoning === true ? piModelEffortLevels(model) : undefined;
      return {
        id,
        name: model.name ?? id,
        ...(isPositiveCount(model.contextWindow)
          ? { contextWindow: model.contextWindow }
          : {}),
        ...(isPositiveCount(model.maxTokens)
          ? { maxOutputTokens: model.maxTokens }
          : {}),
        ...(input?.length ? { inputModalities: input } : {}),
        ...(model.reasoning === false
          ? { supportsEffort: false, supportedEffortLevels: [] }
          : levels
            ? {
                supportsEffort: levels.length > 0,
                supportedEffortLevels: levels,
              }
            : {}),
      };
    });
}

/** Env var carrying YA's literal launch instructions to the pi extension. */
export const PI_LAUNCH_INSTRUCTIONS_ENV = "YEP_PI_LAUNCH_INSTRUCTIONS";

/**
 * Combined launch instructions for pi's `before_agent_start` extension hook.
 *
 * Passing instructions through YA's extension (instead of `--append-system-prompt`)
 * keeps pi's native global and trusted project `APPEND_SYSTEM.md` discovery
 * intact and prevents literal operator text from being treated as a file path.
 * The extension deletes this variable on load before any tool runs.
 */
export function piLaunchInstructionsText(
  options: Pick<
    StartSessionOptions,
    "globalInstructions" | "agentApiInstructions" | "machineControlInstructions"
  >,
): string | undefined {
  const fragments = [
    options.globalInstructions,
    options.agentApiInstructions,
    options.machineControlInstructions,
  ]
    .map((fragment) => fragment?.trim())
    .filter((fragment): fragment is string => Boolean(fragment));
  return fragments.length > 0 ? fragments.join("\n\n") : undefined;
}

/**
 * The thinking level a live pi session asks for, shared by the turn loop and
 * the live controls.
 */
export interface PiThinkingState {
  /**
   * YA's chosen effort; undefined while YA defers to pi's level or thinking
   * is off. A refused turn lowers it, so later turns start from what worked.
   */
  effort: EffortLevel | undefined;
  /** pi's active level, as last set or reported by `thinking_level_changed`. */
  level: string | undefined;
  /** pi's own level before YA changed it: what clearing YA's effort restores. */
  defaultLevel: string | undefined;
  /** Present while YA holds thinking off: the effort turning it on restores. */
  off?: { effort: EffortLevel | undefined };
  /** The current model as YA names it (`provider/id`), when known. */
  model?: string;
}

export function createPiThinkingState(
  options: Pick<StartSessionOptions, "effort" | "thinking">,
  piLevel: string | undefined,
  startupLevel?: string,
): PiThinkingState {
  const off = options.thinking?.type === "disabled";
  return {
    effort: off ? undefined : options.effort,
    level: startupLevel ?? piLevel,
    defaultLevel: piLevel,
    ...(off ? { off: { effort: options.effort } } : {}),
  };
}

export async function setPiThinkingLevel(
  client: PiRpcClient,
  level: string,
): Promise<string> {
  const response = await client.request({ type: "set_thinking_level", level });
  if (!response.success)
    throw new Error(response.error ?? `Pi rejected thinking level ${level}`);
  // Pi may clamp the requested level for the active model; confirm effective state.
  const state = await client
    .request({ type: "get_state" }, 5_000)
    .catch(() => undefined);
  const effective = state?.success
    ? (state.data as { thinkingLevel?: unknown } | undefined)?.thinkingLevel
    : undefined;
  return typeof effective === "string" && effective ? effective : level;
}

/** pi's default when YA has no effort of its own to ask for. */
function piDefaultOnLevel(state: PiThinkingState): string {
  return state.defaultLevel && state.defaultLevel !== "off"
    ? state.defaultLevel
    : "medium";
}

/**
 * Live effort change. Undefined clears YA's choice, returning pi to the level
 * it chose itself, or `medium` when that was off. While YA holds thinking off
 * the effort is kept for when thinking returns rather than turning it on.
 */
export async function setPiEffort(
  client: PiRpcClient,
  state: PiThinkingState,
  effort: EffortLevel | undefined,
): Promise<void> {
  if (state.off) {
    state.off = { effort };
    return;
  }
  const level = effort ?? piDefaultOnLevel(state);
  const effective = await setPiThinkingLevel(client, level);
  state.effort = effort;
  state.level = effective;
}

/**
 * Live thinking toggle. Null or a non-positive budget turns thinking off; a
 * positive one turns it back on at the effort it had, else pi's default.
 */
export async function setPiMaxThinkingTokens(
  client: PiRpcClient,
  state: PiThinkingState,
  tokens: number | null,
): Promise<void> {
  if (tokens === null || tokens <= 0) {
    if (!state.off) state.off = { effort: state.effort };
    const effective = await setPiThinkingLevel(client, "off");
    state.effort = undefined;
    state.level = effective;
    return;
  }
  if (!state.off && state.level !== "off") return;
  const effort = state.off ? state.off.effort : state.effort;
  const level = effort ?? piDefaultOnLevel(state);
  const effective = await setPiThinkingLevel(client, level);
  state.off = undefined;
  state.effort = effort;
  state.level = effective;
}

interface PiCommandInfo {
  name?: unknown;
  description?: unknown;
  source?: unknown;
}

/**
 * pi's command inventory as YA slash commands: extension commands, prompt
 * templates and skills (`skill:<name>`), all sent as `/name` prompts, plus
 * `/compact`, which YA runs through pi's RPC.
 */
export async function piSlashCommands(
  client: PiRpcClient,
): Promise<SlashCommand[]> {
  const response = await client.request({ type: "get_commands" }, 10_000);
  if (!response.success)
    throw new Error(response.error ?? "Pi did not list its commands");
  const listed =
    (response.data as { commands?: PiCommandInfo[] } | undefined)?.commands ??
    [];
  const commands: SlashCommand[] = [
    {
      name: "compact",
      description: "Summarize the conversation to free context",
      argumentHint: "[instructions]",
      invocation: { kind: "native", prefix: "/" },
    },
  ];
  const seen = new Set(commands.map((command) => command.name));
  for (const command of listed) {
    if (typeof command.name !== "string") continue;
    const name = command.name.replace(/^\//, "").trim();
    const source =
      typeof command.source === "string" ? command.source : undefined;
    if (
      !name ||
      seen.has(name) ||
      (source === "extension" &&
        (name === PI_EFFORT_RETRY_COMMAND || name === PI_USER_TURN_COMMAND))
    )
      continue;
    seen.add(name);
    commands.push({
      name,
      description:
        typeof command.description === "string" ? command.description : "",
      invocation: {
        kind: source === "skill" ? "skill" : "native",
        prefix: "/",
      },
      ...(source ? { providerDetails: { pi: { source } } } : {}),
    });
  }
  return commands;
}

/** pi's current context-window reading (`get_session_stats.contextUsage`). */
export interface PiContextUsage {
  /** Null when pi cannot estimate yet, e.g. right after compaction. */
  tokens: number | null;
  contextWindow: number;
}

export async function readPiContextUsage(
  client: PiRpcClient,
  timeoutMs = 5_000,
): Promise<PiContextUsage | undefined> {
  const response = await client.request(
    { type: "get_session_stats" },
    timeoutMs,
  );
  if (!response.success) return undefined;
  const usage = (
    response.data as
      | { contextUsage?: { tokens?: unknown; contextWindow?: unknown } }
      | undefined
  )?.contextUsage;
  if (!usage || !isPositiveCount(usage.contextWindow)) return undefined;
  const tokens =
    typeof usage.tokens === "number" &&
    Number.isFinite(usage.tokens) &&
    usage.tokens >= 0
      ? usage.tokens
      : null;
  return { tokens, contextWindow: usage.contextWindow };
}

/**
 * The context meter frame for a settled pi turn. A turn's `result` usage sums
 * every model request of the run, so it overstates what the window holds;
 * pi's own estimate is what it compacts by.
 */
export function piContextUsageFrame(
  sessionId: string,
  usage: PiContextUsage,
): SDKMessage | undefined {
  if (usage.tokens === null) return undefined;
  return {
    type: "system",
    subtype: "token_usage",
    uuid: randomUUID(),
    session_id: sessionId,
    isSynthetic: true,
    usage: { input_tokens: usage.tokens },
    model_context_window: usage.contextWindow,
  } as SDKMessage;
}

/** pi reports one total, so the breakdown is used versus free. */
export async function piContextBreakdown(
  client: PiRpcClient,
  model: string | undefined,
): Promise<ContextBreakdown> {
  const usage = await readPiContextUsage(client);
  if (!usage || usage.tokens === null)
    throw new Error("Pi context usage is not currently available");
  const used = usage.tokens;
  return {
    model: model ?? "",
    totalTokens: used,
    maxTokens: usage.contextWindow,
    categories: [
      { key: "other", name: "Context", tokens: used, kind: "used" },
      {
        key: "free",
        name: "Free space",
        tokens: Math.max(0, usage.contextWindow - used),
        kind: "free",
      },
    ],
  };
}

/** `provider/id` for a pi model object, as YA's catalog names it. */
export function piModelId(model: unknown): string | undefined {
  const m = model as { provider?: unknown; id?: unknown } | null | undefined;
  return typeof m?.provider === "string" && typeof m.id === "string"
    ? `${m.provider}/${m.id}`
    : undefined;
}
