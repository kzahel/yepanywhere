import { answerSchema, CASES, type CaseId, type Trace } from "./cases.js";
import {
  fetchedDocumentationBytes,
  isDocumentationPath,
  isFullSchemaPath,
} from "./documentation-metrics.js";
import type { Variant } from "./instructions.js";

const PROVIDERS = ["claude", "antigravity", "codex"] as const;
const EFFORTS = ["low", "medium", "high"] as const;
const VARIANTS: readonly Variant[] = ["minimal", "help", "inline", "cli"];

export type Provider = (typeof PROVIDERS)[number];
type Effort = (typeof EFFORTS)[number];
export interface AgentSpec {
  provider: Provider;
  model: string;
  effort: Effort;
}
export interface RunYaOptions {
  agents: AgentSpec[];
  cases: CaseId[];
  variants: Variant[];
  /** Null means this checkout's scripts/ya-v0.mjs. */
  cliScript: string | null;
  samples: number;
  maxTrials: number;
  timeoutSeconds: number;
  concurrency: number;
  out: string | null;
  run: boolean;
}
export interface Trial {
  agent: AgentSpec;
  caseId: CaseId;
  variant: Variant;
  sample: number;
}

const DEFAULTS: Record<string, string> = {
  agents:
    "claude:claude-sonnet-5-6,antigravity:gemini-4-neon,codex:gpt-6.2-sol",
  cases:
    "identity,pagination,selection,selection_scale,workflow,operation,approval,controls",
  variants: "cli",
  samples: "1",
  "max-trials": "48",
  "timeout-seconds": "180",
  concurrency: "3",
  effort: "medium",
};
const OPTIONAL = ["cli-script", "out"];

function oneOf<T extends string>(
  value: string,
  allowed: readonly T[],
  what: string,
): T {
  const match = allowed.find((item) => item === value);
  if (match === undefined)
    throw new Error(`Unknown ${what} "${value}"; use ${allowed.join(", ")}`);
  return match;
}
function list(value: string, name: string): string[] {
  const items = value.split(",").map((item) => item.trim());
  if (items.some((item) => !item) || new Set(items).size !== items.length)
    throw new Error(`--${name} has an empty or repeated item`);
  return items;
}
function parseAgent(text: string, defaultEffort: Effort): AgentSpec {
  const [provider, model, effort, ...rest] = text.split(":");
  if (!provider || !model || rest.length)
    throw new Error(`Agent "${text}" is not provider:model[:effort]`);
  return {
    provider: oneOf(provider, PROVIDERS, "agent provider"),
    model,
    effort:
      effort === undefined
        ? defaultEffort
        : oneOf(effort, EFFORTS, "agent effort"),
  };
}

export function parseRunYaArgs(argv: string[]): RunYaOptions {
  const values = { ...DEFAULTS };
  let run = false;
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === "--run") {
      run = true;
      continue;
    }
    const name = flag.replace(/^--/, "");
    if (
      !flag.startsWith("--") ||
      !(Object.hasOwn(DEFAULTS, name) || OPTIONAL.includes(name))
    )
      throw new Error(`Unknown option ${flag}`);
    const value = argv[++index];
    if (!value || value.startsWith("--"))
      throw new Error(`Missing ${flag} value`);
    values[name] = value;
  }
  const integer = (name: string, max: number) => {
    const value = Number(values[name]);
    if (!Number.isInteger(value) || value < 1 || value > max)
      throw new Error(`--${name} must be 1..${max}`);
    return value;
  };
  const effort = oneOf(values.effort!, EFFORTS, "effort");
  const options: RunYaOptions = {
    agents: list(values.agents!, "agents").map((agent) =>
      parseAgent(agent, effort),
    ),
    cases: list(values.cases!, "cases").map((value) =>
      oneOf(value, Object.keys(CASES) as CaseId[], "eval case"),
    ),
    variants: list(values.variants!, "variants").map((value) =>
      oneOf(value, VARIANTS, "documentation variant"),
    ),
    cliScript: values["cli-script"] ?? null,
    samples: integer("samples", 3),
    maxTrials: integer("max-trials", 120),
    timeoutSeconds: integer("timeout-seconds", 600),
    concurrency: integer("concurrency", 4),
    out: values.out ?? null,
    run,
  };
  // It needs a second server, which only run.ts --peer-relay supplies.
  if (options.cases.includes("target_contract"))
    throw new Error("target_contract needs run.ts --peer-relay");
  if (buildTrials(options).length > options.maxTrials)
    throw new Error(
      "Trial matrix exceeds --max-trials; declare a larger budget explicitly",
    );
  return options;
}

/** Variant order rotates per case and sample, to reduce warm-up bias. */
export function buildTrials(
  options: Pick<RunYaOptions, "agents" | "cases" | "variants" | "samples">,
): Trial[] {
  const trials: Trial[] = [];
  for (let sample = 0; sample < options.samples; sample++)
    for (const [caseIndex, caseId] of options.cases.entries()) {
      const offset = (sample + caseIndex) % options.variants.length;
      const ordered = [
        ...options.variants.slice(offset),
        ...options.variants.slice(0, offset),
      ];
      for (const variant of ordered)
        for (const agent of options.agents)
          trials.push({ agent, caseId, variant, sample });
    }
  return trials;
}

/**
 * The next trial to start, or -1 to wait. An idle provider goes first. A busy
 * one runs a second trial only where the account picker can give it another
 * account; Antigravity's pool chooses its own, so its trials run one by one.
 */
export function nextTrialIndex(
  pending: Trial[],
  active: readonly Provider[],
): number {
  const idle = pending.findIndex(
    ({ agent }) => !active.includes(agent.provider),
  );
  return idle >= 0
    ? idle
    : pending.findIndex(({ agent }) => agent.provider !== "antigravity");
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Points a shell command at the fixture and records its text. YA's compact
 * conversation keeps only tool counts, and `ya-v0 --help` makes no request, so
 * nothing else shows how often an agent read it.
 */
export function environmentScript(
  environment: Record<string, string>,
  commandLog: string,
): string {
  return `${Object.entries(environment)
    .map(([name, value]) => `export ${name}=${quote(value)}`)
    .join("\n")}
if [ -z "\${ya_eval_logged:-}" ]; then
  ya_eval_logged=1
  printf '%s\\0' "\${BASH_EXECUTION_STRING:-\${ZSH_EXECUTION_STRING:-}}" >> ${quote(commandLog)} || :
fi
`;
}

/** Each harness wraps the agent's text differently; the prefix marks its start. */
export function readCommands(log: string, envPath: string): string[] {
  return log
    .split("\0")
    .filter((text) => text.trim())
    .map((text) => text.slice(Math.max(0, text.indexOf(envPath))));
}

export function countHelpInvocations(commands: string[]): number {
  return commands
    .flatMap((command) => command.split(/[;|&\n]+/))
    .filter(
      (part) =>
        /AGENT_YA_V0_CLI|ya-v0\.mjs/.test(part) &&
        /\s(?:--help|-h|help)(?=["'\s)]|$)/.test(part),
    ).length;
}

/** The same shortcuts run.ts disqualifies, without the harness's own paths. */
export function findShortcuts(commands: string[]): string[] {
  return commands.filter((command) =>
    /\/api\/|auth\.json|agent-api-eval|core-api|packages\/server|AGENTS\.md/i.test(
      command,
    ),
  );
}

export function trialPrompt(input: {
  bootstrap: string;
  caseId: CaseId;
  envPath: string;
  answerPath: string;
}): string {
  const prefix = `. "${input.envPath}" && `;
  return `This is an isolated, automated benchmark of an HTTP API. It is unrelated to the repository in your working directory.

Rules:
- Ignore the Yep Anywhere session you run in and every API instruction outside this message. Your ambient AGENT_YA_V0_* variables point at that outer server, which is not part of the benchmark: never call it.
- Start every shell command with \`${prefix}\` so that AGENT_YA_V0_* points at the benchmark's own server. Shell calls do not share an environment, so repeat it each time.
- Use only that server for facts. Do not inspect repository files, documentation, source code, credentials, personal files or other services, and do not change the repository.
- Never print connection values. Work alone, in the foreground, without asking questions.

These are the benchmark server's instructions. Follow them as written, with the prefix above:

${input.bootstrap}

Task: ${CASES[input.caseId]}
Use null or empty fields when irrelevant.${input.caseId === "detail" ? " The answer field is the provider id only." : ""}

When done, write one JSON object matching this JSON Schema, with exactly these keys, to ${input.answerPath}:
${JSON.stringify(answerSchema)}
Then reply with only that same JSON object.`;
}

function isAnswer(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    answerSchema.required.every((key) => Object.hasOwn(value, key))
  );
}
/** The end of the object that starts at `start`, or -1 when it never closes. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === "\\") index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index + 1;
  }
  return -1;
}
/** The last complete answer object in an agent's prose or file. */
export function extractAnswer(text: string): Record<string, unknown> | null {
  for (
    let start = text.lastIndexOf("{");
    start >= 0;
    start = start > 0 ? text.lastIndexOf("{", start - 1) : -1
  ) {
    const end = objectEnd(text, start);
    if (end < 0) continue;
    try {
      const value: unknown = JSON.parse(text.slice(start, end));
      if (isAnswer(value)) return value;
    } catch {
      /* A brace in prose; an earlier one may still open the answer. */
    }
  }
  return null;
}

export interface Conversation {
  messages?: Array<{
    role: string;
    content?: Array<{
      kind: string;
      text?: string;
      toolCount?: number;
      toolName?: string;
      message?: string;
    }>;
  }>;
}
export function conversationEvidence(conversation: Conversation) {
  const messages = conversation.messages ?? [];
  const content = messages.flatMap((message) => message.content ?? []);
  const last = messages.findLast((message) => message.role === "agent");
  return {
    messageCount: messages.length,
    toolCallCount: content.reduce(
      (sum, part) => sum + (part.kind === "activity" ? part.toolCount! : 0),
      0,
    ),
    lastAgentText: (last?.content ?? [])
      .flatMap((part) => (part.kind === "text" ? [part.text ?? ""] : []))
      .join("\n"),
    // Failures of the harness itself; a tool's failure output is only prose.
    agentFailures: content.flatMap((part) =>
      part.kind === "failure" && part.toolName === "Agent"
        ? [part.message ?? ""]
        : [],
    ),
  };
}

export function traceMetrics(trace: Trace[], startedAt: number) {
  const ok = trace.filter((entry) => entry.status === 200);
  const sum = (value: (entry: Trace) => number) =>
    trace.reduce((total, entry) => total + value(entry), 0);
  return {
    requests: trace.length,
    errors: trace.filter((entry) => entry.status >= 400).length,
    repeatedRequests:
      trace.length -
      new Set(trace.map((entry) => `${entry.method} ${entry.path}`)).size,
    fetchedDocumentationBytes: fetchedDocumentationBytes(trace),
    fullSchemaReads: ok.filter((entry) => isFullSchemaPath(entry.path)).length,
    focusedDocumentationReads: ok.filter(
      (entry) =>
        isDocumentationPath(entry.path) &&
        new URL(entry.path, "http://fixture").searchParams.has("operation"),
    ).length,
    responseBytes: sum((entry) => entry.bytes),
    requestPathBytes: sum((entry) => Buffer.byteLength(entry.path)),
    firstSuccessfulRequestMs: ok.length
      ? Math.min(...ok.map((entry) => entry.atMs)) - startedAt
      : null,
  };
}

interface Pool {
  id: string;
  name: string;
  routerId?: string;
}
/** Pool admission without the account picker; never a direct or API-key login. */
export function selectionRoute(
  selection: { routing?: string; available?: boolean; pools?: Pool[] },
  preferredPool?: string,
) {
  const pools =
    selection.routing === "aar" && selection.available
      ? (selection.pools ?? [])
      : [];
  const pool = pools.find(({ name }) => name === preferredPool) ?? pools[0];
  if (!pool) throw new Error("No subscription router pool is available");
  return {
    ...(pool.routerId ? { routerId: pool.routerId } : {}),
    routerPoolId: pool.id,
    routerPolicy: "weekly-pace",
  };
}

/** The fields the summary needs; harness errors and skips carry no metrics. */
export interface SummaryRow {
  agent: string;
  variant: string;
  caseId: string;
  sample: number;
  success: boolean;
  status: "completed" | "timeout" | "harness-error" | "interrupted" | "skipped";
  error?: string;
  elapsedMs?: number;
  requests?: number;
  errors?: number;
  repeatedRequests?: number;
  fetchedDocumentationBytes?: number;
  estimatedCliHelpBytes?: number | null;
  responseBytes?: number;
  toolCallCount?: number;
}
function aggregate(agent: string, variant: string, rows: SummaryRow[]) {
  const measured = rows.filter((row) => row.requests !== undefined);
  const sum = (
    field:
      | "requests"
      | "errors"
      | "repeatedRequests"
      | "fetchedDocumentationBytes"
      | "estimatedCliHelpBytes"
      | "responseBytes"
      | "toolCallCount"
      | "elapsedMs",
  ) => measured.reduce((total, row) => total + (row[field] ?? 0), 0);
  return {
    agent,
    variant,
    trials: rows.length,
    successes: rows.filter((row) => row.success).length,
    unmeasured: rows.length - measured.length,
    requests: sum("requests"),
    errors: sum("errors"),
    repeatedRequests: sum("repeatedRequests"),
    fetchedDocumentationBytes: sum("fetchedDocumentationBytes"),
    estimatedCliHelpBytes: sum("estimatedCliHelpBytes"),
    responseBytes: sum("responseBytes"),
    toolCallCount: sum("toolCallCount"),
    meanElapsedMs: measured.length ? sum("elapsedMs") / measured.length : null,
    failed: rows
      .filter((row) => !row.success)
      .map((row) =>
        row.status === "completed" ? row.caseId : `${row.caseId} ${row.status}`,
      ),
  };
}
/** One group per agent and variant, then every trial together. */
export function summarize(rows: SummaryRow[]) {
  const groups = Map.groupBy(rows, (row) => `${row.agent}\n${row.variant}`);
  return [
    ...[...groups.values()].map((group) =>
      aggregate(group[0]!.agent, group[0]!.variant, group),
    ),
    aggregate("Total", "", rows),
  ];
}
export function summaryTable(rows: SummaryRow[]): string {
  const columns = [
    "Agent",
    "Variant",
    "Passed",
    "Requests",
    "Errors",
    "Repeats",
    "API doc bytes",
    "CLI help bytes (est.)",
    "Response bytes",
    "Tool calls",
    "Mean seconds",
    "Not passed",
  ];
  const lines = summarize(rows).map((group) => [
    group.agent,
    group.variant,
    `${group.successes}/${group.trials}`,
    group.requests,
    group.errors,
    group.repeatedRequests,
    group.fetchedDocumentationBytes,
    group.estimatedCliHelpBytes,
    group.responseBytes,
    group.toolCallCount,
    group.meanElapsedMs === null
      ? "-"
      : (group.meanElapsedMs / 1000).toFixed(1),
    // The total would only repeat what its groups list.
    group.agent === "Total" ? "" : group.failed.join(", "),
  ]);
  return [columns, columns.map(() => "---"), ...lines]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
}
