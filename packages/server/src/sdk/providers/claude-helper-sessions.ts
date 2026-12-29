/**
 * One-shot Claude queries YA runs beside a live session: the on-return recap,
 * summaries generated from a forked transcript, and the prompt-cache keepalive.
 */

import { homedir } from "node:os";
import {
  type SDKMessage as AgentSDKMessage,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import {
  fromUrlProjectId,
  HELPER_SIDE_MODEL_CHEAPEST,
} from "@yep-anywhere/shared";
import type { SessionSandboxRuntime } from "../../session-sandbox.js";
import { createSandboxedClaudeSpawn } from "./claude-child-spawn.js";
import { resolveLocalClaudeCodeExecutable } from "./claude-executable.js";
import { claudeNativeSourceEnvironment } from "./claude-native-source.js";
import { extractPromptCacheRefreshUsage } from "./claude-prompt-cache-usage.js";
import {
  type ClaudeProviderHost,
  claudeHostSystemPrompt,
  claudeHostToolOptions,
} from "./claude-provider-host.js";
import { DEFAULT_CLAUDE_PROVIDER_GENERATION_OPTIONS } from "./claude-session-options.js";
import {
  type GatewayRoute,
  claudeSettingSources,
} from "./claude-session-settings.js";
import {
  assertProviderForkSource,
  type PromptCacheRefreshResult,
  type StartSessionOptions,
  type SummaryGenerationRequest,
  type SummaryGenerationResult,
} from "./types.js";

const CLAUDE_PROMPT_CACHE_KEEPALIVE_TIMEOUT_MS = 60_000;
const CLAUDE_PROMPT_CACHE_KEEPALIVE_MAX_BUDGET_USD = 0.02;

function extractClaudeAssistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  let text = "";
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: string }).type === "text" &&
      typeof (block as { text?: string }).text === "string"
    ) {
      text += (block as { text: string }).text;
    }
  }
  return text;
}

/** Runs a non-persisted helper query, so nothing lands in the session's JSONL. */
export async function generateClaudeSideSessionRecap(
  host: ClaudeProviderHost,
  recentAssistantText: string[],
  model?: string,
): Promise<string> {
  const trimmed = recentAssistantText
    .map((text) => text.trim())
    .filter((text) => text.length > 0);
  if (trimmed.length === 0) {
    throw new Error("No recent assistant text to summarize");
  }

  // Bound the input. The recent buffer is already small per entry, but
  // cap total to keep the ephemeral query cheap and well within the
  // helper context window even on long sessions.
  const MAX_TOTAL_CHARS = 6000;
  let total = 0;
  const tail: string[] = [];
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const entry = trimmed[i] ?? "";
    if (total + entry.length > MAX_TOTAL_CHARS) {
      break;
    }
    tail.unshift(entry);
    total += entry.length;
  }
  if (tail.length === 0) {
    // The most recent entry alone exceeded the cap; take its tail.
    const last = trimmed[trimmed.length - 1] ?? "";
    tail.push(last.slice(-MAX_TOTAL_CHARS));
  }

  const transcript = tail
    .map((text, idx) => `--- Assistant turn ${idx + 1} ---\n${text}`)
    .join("\n\n");
  const userPrompt = [
    "The user stepped away and is coming back. Recap in under 40 words,",
    "1-2 plain sentences, no markdown. Lead with the overall thrust of what",
    "the assistant did or is doing; mention any pending next action.",
    "Do not greet, do not ask a question, do not add a sign-off.",
    "",
    "Recent assistant output:",
    transcript,
  ].join("\n");

  const abortController = new AbortController();
  const RECAP_TIMEOUT_MS = 20_000;
  const timeout = setTimeout(() => abortController.abort(), RECAP_TIMEOUT_MS);
  timeout.unref?.();

  async function* singlePrompt(): AsyncGenerator<{
    type: "user";
    message: { role: "user"; content: string };
    parent_tool_use_id: null;
    session_id: string;
  }> {
    yield {
      type: "user",
      message: { role: "user", content: userPrompt },
      parent_tool_use_id: null,
      session_id: "",
    };
  }

  const helperModel = model === HELPER_SIDE_MODEL_CHEAPEST ? "haiku" : model;

  try {
    const sdkQuery = query({
      prompt: singlePrompt(),
      options: {
        ...DEFAULT_CLAUDE_PROVIDER_GENERATION_OPTIONS,
        cwd: homedir(),
        abortController,
        permissionMode: "default",
        persistSession: false,
        pathToClaudeCodeExecutable: resolveLocalClaudeCodeExecutable(),
        env: host.getEnv(helperModel),
        ...host.getHelperToolOptions(helperModel),
        model: host.modelForClaudeCode(helperModel),
        maxTurns: 1,
        systemPrompt:
          "You are a recap helper. Reply with the recap text only, no preamble.",
      },
    });

    let text = "";
    for await (const message of sdkQuery as AsyncIterable<AgentSDKMessage>) {
      if (
        message.type === "assistant" &&
        typeof message.message?.content !== "undefined"
      ) {
        text += extractClaudeAssistantText(message.message.content);
      }
      if (message.type === "result") {
        break;
      }
    }
    const cleaned = text
      .replace(/\s*\(disable recaps in \/config\)\s*$/u, "")
      .trim();
    if (!cleaned) {
      throw new Error("Recap generation returned empty text");
    }
    return cleaned;
  } finally {
    clearTimeout(timeout);
    abortController.abort();
  }
}

export async function generateClaudeForkSummary(
  host: ClaudeProviderHost,
  request: Extract<SummaryGenerationRequest, { strategy: "fork" }>,
): Promise<SummaryGenerationResult> {
  assertProviderForkSource(
    {
      nativeSessionId: request.generatorSessionId,
      nativeSource: request.nativeSource,
    },
    host.providerName(),
  );
  const { model, nativeSource, sessionSandbox } = request;
  const summaryEnv = host.getEnv(model);
  const nativeCwd = nativeSource
    ? await claudeNativeSourceEnvironment(
        nativeSource,
        fromUrlProjectId(nativeSource.projectId),
        sessionSandbox,
        summaryEnv,
      )
    : request.cwd;
  if (request.signal?.aborted)
    throw new DOMException("Summary generation cancelled", "AbortError");
  const userPrompt =
    request.purpose === "session-retitle"
      ? createSessionRetitlePrompt(request)
      : request.purpose === "recap"
        ? createForkedRecapPrompt()
        : createForkAfterSummaryPrompt(request);
  const abortController = new AbortController();
  const abortFromJob = () => abortController.abort();
  if (request.signal?.aborted) {
    abortController.abort();
  } else {
    request.signal?.addEventListener("abort", abortFromJob, { once: true });
  }
  const SUMMARY_TIMEOUT_MS = 60_000;
  const timeout = setTimeout(() => abortController.abort(), SUMMARY_TIMEOUT_MS);
  timeout.unref?.();

  async function* singlePrompt(): AsyncGenerator<{
    type: "user";
    message: { role: "user"; content: string };
    parent_tool_use_id: null;
    session_id: string;
  }> {
    yield {
      type: "user",
      message: { role: "user", content: userPrompt },
      parent_tool_use_id: null,
      session_id: request.generatorSessionId,
    };
  }

  try {
    const sdkQuery = query({
      prompt: singlePrompt(),
      options: {
        ...DEFAULT_CLAUDE_PROVIDER_GENERATION_OPTIONS,
        cwd: nativeCwd,
        abortController,
        permissionMode: "default",
        pathToClaudeCodeExecutable: resolveLocalClaudeCodeExecutable(),
        env: summaryEnv,
        ...claudeHostToolOptions(
          host,
          { model, withoutMcpServers: true },
          sessionSandbox,
        ),
        model: host.modelForClaudeCode(model),
        resume: request.generatorSessionId,
        maxTurns: 1,
        spawnClaudeCodeProcess: request.sessionSandbox
          ? createSandboxedClaudeSpawn(request.sessionSandbox)
          : undefined,
        systemPrompt: {
          type: "custom",
          snapshot: false,
          prompt: [
            request.sessionSandbox?.instructions?.text,
            request.purpose === "session-retitle"
              ? "You are a title helper. Reply with the session title only, no preamble."
              : request.purpose === "recap"
                ? "You are a recap helper. Reply with the recap text only, no preamble."
                : "You are a handoff summary helper. Reply with the summary text only, no preamble.",
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
      },
    });

    let text = "";
    for await (const message of sdkQuery as AsyncIterable<AgentSDKMessage>) {
      if (
        message.type === "assistant" &&
        typeof message.message?.content !== "undefined"
      ) {
        text += extractClaudeAssistantText(message.message.content);
      }
      if (message.type === "result") {
        break;
      }
    }
    const cleaned = text.trim();
    if (!cleaned) {
      throw new Error("Summary generation returned empty text");
    }
    return { text: cleaned };
  } finally {
    clearTimeout(timeout);
    request.signal?.removeEventListener("abort", abortFromJob);
    abortController.abort();
  }
}

function createForkAfterSummaryPrompt(
  request: Extract<SummaryGenerationRequest, { purpose: "fork-after-summary" }>,
): string {
  const instructions = request.instructions?.trim();
  const boundaryContext = request.afterTurnContext?.trim();
  return [
    "The first non-empty line must be a concise title of at most 120 characters, with no trailing period.",
    "Write it as: Title: <title>",
    "Then leave one blank line before the handoff summary.",
    "",
    "Summarize the useful state after the retained fork boundary for a peer-agent handoff.",
    `The target fork retains the conversation through completed-turn message id ${request.afterTurnMessageId}.`,
    boundaryContext
      ? `The retained boundary is the completed turn ending with this excerpt:\n${boundaryContext}`
      : undefined,
    "The target fork already includes the original request and the assistant/tool work through that selected completed turn.",
    "Do not repeat setup, instruction loading, initial repository orientation, or investigation already present in that retained prefix.",
    "Preserve decisions, constraints, current state, changed files, verification evidence, open risks, and the next useful action.",
    "Do not continue the task. Write text that can be submitted as the next user turn in the target fork.",
    instructions ? "" : undefined,
    instructions ? "Additional user instructions:" : undefined,
    instructions || undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join("\n");
}

function createForkedRecapPrompt(): string {
  return [
    "The user stepped away and is coming back.",
    "Recap the current session state in under 40 words, 1-2 plain sentences, no markdown.",
    "Lead with what the assistant did or is doing; mention any pending next action.",
    "Do not greet, do not ask a question, do not add a sign-off.",
  ].join("\n");
}

function createSessionRetitlePrompt(
  request: Extract<SummaryGenerationRequest, { purpose: "session-retitle" }>,
): string {
  const lengthTarget = request.lengthTarget ?? 80;
  const currentTitle = request.currentTitle?.trim();
  return [
    "What is a good new title for this session?",
    "",
    `Target length: under ${lengthTarget} characters.`,
    currentTitle ? `Current title: ${currentTitle}` : undefined,
    "Prefer a concrete task/result phrase over a generic chat title.",
    "Return only the title. Do not quote it. Do not add a trailing period.",
  ]
    .filter((part): part is string => part !== undefined)
    .join("\n");
}

export interface ClaudePromptCacheRefreshOptions {
  sessionId: string;
  cwd: string;
  model?: string;
  gatewayRoute?: GatewayRoute;
  thinking?: StartSessionOptions["thinking"];
  effort?: StartSessionOptions["effort"];
  globalInstructions?: string;
  bootInstructions?: StartSessionOptions["bootInstructions"];
  withoutMcpServers?: boolean;
  pathToClaudeCodeExecutable?: string;
  env: Record<string, string | undefined>;
  sessionSandbox?: SessionSandboxRuntime;
}

export async function refreshClaudePromptCache(
  host: ClaudeProviderHost,
  options: ClaudePromptCacheRefreshOptions,
): Promise<PromptCacheRefreshResult> {
  const abortController = new AbortController();
  const timeout = setTimeout(
    () => abortController.abort(),
    CLAUDE_PROMPT_CACHE_KEEPALIVE_TIMEOUT_MS,
  );
  timeout.unref?.();

  async function* singlePrompt(): AsyncGenerator<{
    type: "user";
    message: { role: "user"; content: string };
    parent_tool_use_id: null;
    session_id: string;
  }> {
    yield {
      type: "user",
      message: {
        role: "user",
        content: "Prompt-cache keepalive only. Reply exactly: OK.",
      },
      parent_tool_use_id: null,
      session_id: options.sessionId,
    };
  }

  const spawnClaudeCodeProcess = options.sessionSandbox
    ? createSandboxedClaudeSpawn(options.sessionSandbox)
    : undefined;

  try {
    const sdkQuery = query({
      prompt: singlePrompt(),
      options: {
        ...DEFAULT_CLAUDE_PROVIDER_GENERATION_OPTIONS,
        cwd: options.cwd,
        resume: options.sessionId,
        abortController,
        permissionMode: "default",
        canUseTool: async () => ({
          behavior: "deny" as const,
          message: "Prompt-cache keepalive does not run tools",
          interrupt: true,
        }),
        // Must match the session's own system prompt to reuse its cache.
        systemPrompt: claudeHostSystemPrompt(host, options),
        settingSources: claudeSettingSources(options.bootInstructions),
        includePartialMessages: false,
        persistSession: false,
        maxTurns: 1,
        maxBudgetUsd: CLAUDE_PROMPT_CACHE_KEEPALIVE_MAX_BUDGET_USD,
        model: host.modelForClaudeCode(options.model, options.gatewayRoute),
        thinking: options.thinking,
        effort: options.effort,
        pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable,
        env: options.env,
        ...claudeHostToolOptions(host, options, options.sessionSandbox),
        spawnClaudeCodeProcess,
      },
    });

    let usage: PromptCacheRefreshResult["usage"];
    for await (const message of sdkQuery as AsyncIterable<AgentSDKMessage>) {
      usage = extractPromptCacheRefreshUsage(message) ?? usage;
      if (message.type === "result") {
        break;
      }
    }

    return {
      mode: "no-context-pollution-nudge",
      refreshed: true,
      usage,
    };
  } finally {
    clearTimeout(timeout);
    abortController.abort();
  }
}
