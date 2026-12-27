import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  apiHelp,
  apiSchema,
  API_REVISION,
} from "../../packages/server/src/core-api/contracts.js";
import type {
  ApiProject,
  ApiSession,
} from "../../packages/server/src/core-api/contracts.js";
import type { ApiReceipt } from "../../packages/server/src/core-api/command-contracts.js";
import type { ApiReceiptFollow } from "../../packages/server/src/core-api/receipt-follow.js";
import type {
  ApiSelection,
  ApiSessionInspection,
} from "../../packages/server/src/core-api/selection-contracts.js";
import { requestJson, resolveConnection } from "../ya-v0.mjs";
import { FIXTURE_REVISION, grade, type Answer } from "./cases.js";
import { createFixture } from "./fixture.js";
import { bootstrap, type Variant } from "./instructions.js";
import {
  buildTrials,
  conversationEvidence,
  countHelpInvocations,
  environmentScript,
  extractAnswer,
  findShortcuts,
  nextTrialIndex,
  parseRunYaArgs,
  readCommands,
  selectionRoute,
  summaryTable,
  traceMetrics,
  trialPrompt,
  type AgentSpec,
  type Conversation,
  type Provider,
  type SummaryRow,
  type Trial,
} from "./run-ya-helpers.js";
import { selectionScale } from "./selection.js";
import { providerLimitReached } from "./support.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ACCOUNT_PICKER = join(homedir(), "code/dotfiles/scripts/ya-pick-account");
const SELF = "/v0/servers/self";
const POLL_MS = 4000;
/** A turn that has written no answer may only be between two turns. */
const IDLE_GRACE_MS = 15_000;
const LAUNCH_MS = 120_000;
const CLEANUP_MS = 45_000;

const bytes = (text: string) => Buffer.byteLength(text);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const agentName = (agent: AgentSpec) => `${agent.provider}/${agent.model}`;

function redact(value: string, secrets: string[]) {
  for (const secret of secrets) value = value.split(secret).join("[REDACTED]");
  return value;
}
function run(file: string, args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolveRun) =>
      execFile(
        file,
        args,
        { timeout: 60_000, maxBuffer: 20_000_000 },
        (error, stdout, stderr) =>
          resolveRun({
            code: error
              ? typeof error.code === "number"
                ? error.code
                : -1
              : 0,
            stdout,
            stderr,
          }),
      ),
  );
}

class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
/** The server this eval runs under, not the fixture its agents talk to. */
class OwnServer {
  private readonly connection = resolveConnection({});
  readonly secret: string = this.connection.authorization;

  async call<T>(
    path: string,
    options: { query?: object; body?: object; key?: string } = {},
  ): Promise<T> {
    const response = await requestJson(this.connection, {
      method: options.body ? "POST" : "GET",
      pathname: `${SELF}${path}`,
      query: options.query,
      body: options.body,
      headers: options.body
        ? { "Idempotency-Key": options.key ?? randomUUID() }
        : {},
      timeoutMs: 30_000,
    });
    if (response.status < 200 || response.status >= 300)
      throw new ApiFailure(
        response.status,
        response.data?.error?.code ?? `http_${response.status}`,
        `${path.split("?")[0]}: ${response.data?.error?.message ?? `HTTP ${response.status}`}`,
      );
    return response.data;
  }

  /** Retries a lost reply or reloading server; a repeated key is one command. */
  async persist<T>(
    path: string,
    deadline: number,
    options: { query?: object; body?: object } = {},
  ): Promise<T> {
    const key = randomUUID();
    for (;;) {
      try {
        return await this.call<T>(path, { ...options, key });
      } catch (error) {
        const refused = error instanceof ApiFailure && error.status !== 503;
        if (refused || performance.now() >= deadline) throw error;
        await delay(1000);
      }
    }
  }

  /** Follows a receipt until its command is admitted or refused. */
  async admitted(
    receipt: ApiReceipt,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<ApiReceipt> {
    let after: string | undefined;
    while (
      ["dispatching", "queued"].includes(receipt.state) &&
      performance.now() < deadline &&
      !signal?.aborted
    ) {
      const next: ApiReceiptFollow = await this.persist(
        `/receipts/${encodeURIComponent(receipt.id)}/follow`,
        deadline,
        { query: { after, waitMs: POLL_MS } },
      );
      after = next.cursor;
      if (next.receipt) receipt = next.receipt;
    }
    return receipt;
  }

  /** Waits until the session's turn is over, blocked, or out of time. */
  async settled(
    sessionId: string,
    deadline: number,
    signal: AbortSignal,
    answered: () => boolean,
  ): Promise<{ state: string; at: number; timedOut: boolean }> {
    let after: string | undefined;
    let state = "launching";
    let quietSince: number | null = null;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      const next: { cursor: string; session: ApiSession | null } =
        await this.persist(
          `/sessions/${encodeURIComponent(sessionId)}/follow`,
          deadline,
          { query: { after, waitMs: POLL_MS } },
        );
      after = next.cursor;
      if (next.session) state = next.session.state;
      const now = performance.now();
      if (state === "waiting-input" || state === "terminated")
        return { state, at: now, timedOut: false };
      if (state !== "idle" && state !== "not-running") {
        quietSince = null;
        continue;
      }
      quietSince ??= now;
      if (answered() || now - quietSince >= IDLE_GRACE_MS)
        return { state, at: quietSince, timedOut: false };
    }
    return { state, at: performance.now(), timedOut: true };
  }

  /** Resolves only once the session is seen to have no running process. */
  async stop(sessionId: string): Promise<void> {
    const deadline = performance.now() + CLEANUP_MS;
    const path = `/sessions/${encodeURIComponent(sessionId)}`;
    try {
      const receipt = await this.persist<ApiReceipt>(`${path}/stop`, deadline, {
        body: {},
      });
      await this.admitted(receipt, deadline);
    } catch (error) {
      if (
        !(error instanceof ApiFailure && error.code === "session_not_running")
      )
        throw error;
    }
    for (;;) {
      const { state } = await this.persist<ApiSession>(path, deadline);
      if (state === "not-running" || state === "terminated") return;
      if (performance.now() >= deadline)
        throw new Error(`Session is still ${state}`);
      await delay(500);
    }
  }
}

/** A linked worktree has no project of its own; it runs under its checkout's. */
async function resolveTarget(server: OwnServer) {
  const projects = new Map<string, string>();
  let cursor: string | null = null;
  do {
    const page: { items: ApiProject[]; nextCursor: string | null } =
      await server.call("/projects", { query: { limit: 100, cursor } });
    for (const { id, path } of page.items)
      projects.set(existsSync(path) ? realpathSync(path) : path, id);
    cursor = page.nextCursor;
  } while (cursor);
  const capabilities = await server.call<{
    sessionLabels?: boolean;
    createSessionWorktree?: boolean;
  }>("/capabilities");
  const labels = capabilities.sessionLabels === true;
  const root = realpathSync(REPO_ROOT);
  const own = projects.get(root);
  if (own) return { projectId: own, labels };
  const git = await run("git", [
    "-C",
    root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const main = projects.get(dirname(git.stdout.trim()));
  if (!main || !capabilities.createSessionWorktree)
    throw new Error(`No Yep Anywhere project matches ${root}`);
  return { projectId: main, worktreePath: root, labels };
}

type Route = ReturnType<typeof selectionRoute> & { routerAccountId?: string };

/** Subscription accounts only, each busy one passed over while others are free. */
class Accounts {
  private readonly busy = new Map<Provider, string[]>();
  private readonly lastKnown = new Map<string, Route>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly server: OwnServer) {}

  /** One pick at a time, so two trials cannot take the same free account. */
  reserve(agent: AgentSpec): Promise<Route> {
    const pick = this.queue.then(async () => {
      const route = await this.pick(agent);
      this.lastKnown.set(`${agent.provider}:${agent.model}`, route);
      if (route.routerAccountId)
        this.busy.set(agent.provider, [
          ...(this.busy.get(agent.provider) ?? []),
          route.routerAccountId,
        ]);
      return route;
    });
    this.queue = pick.catch(() => {});
    return pick;
  }

  release(agent: AgentSpec, route: Route) {
    const busy = this.busy.get(agent.provider) ?? [];
    const index = busy.indexOf(route.routerAccountId ?? "");
    if (index >= 0) busy.splice(index, 1);
  }

  private async pick(agent: AgentSpec): Promise<Route> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (agent.provider !== "antigravity" && existsSync(ACCOUNT_PICKER)) {
          const picked = await this.pickAccount(agent);
          if (picked) return picked;
        }
        return selectionRoute(
          await this.server.call<ApiSelection>("/selection", {
            query: { provider: agent.provider },
          }),
          agent.provider === "antigravity" ? "personal-antigravity" : undefined,
        );
      } catch (error) {
        lastError = error;
        if (attempt < 2) await delay(1_000 * (attempt + 1));
      }
    }
    const cached = this.lastKnown.get(`${agent.provider}:${agent.model}`);
    if (cached) return cached;
    throw lastError;
  }

  /** Null when the picker itself could not run. */
  private async pickAccount(agent: AgentSpec): Promise<Route | null> {
    const excluded = (this.busy.get(agent.provider) ?? []).flatMap((id) => [
      "--exclude",
      id,
    ]);
    // Sharing a busy account comes before spending a small personal one.
    for (const extra of [
      ...(excluded.length ? [excluded] : []),
      [],
      ["--include-small"],
    ]) {
      const { code, stdout } = await run(ACCOUNT_PICKER, [
        "--provider",
        agent.provider,
        "--server",
        "self",
        "--model",
        agent.model,
        "--json",
        ...extra,
      ]);
      if (code === 1) continue;
      if (code !== 0) return null;
      const fields: Partial<Route> | null = JSON.parse(stdout).launchFields;
      if (!fields?.routerPoolId || !fields.routerPolicy)
        throw new Error("Account picker returned no router pool");
      return {
        ...(fields.routerId ? { routerId: fields.routerId } : {}),
        routerPoolId: fields.routerPoolId,
        routerPolicy: fields.routerPolicy,
        ...(fields.routerAccountId
          ? { routerAccountId: fields.routerAccountId }
          : {}),
      };
    }
    throw new Error(`No eligible ${agent.provider} subscription account`);
  }
}

class Eval {
  readonly leftovers: string[] = [];
  readonly accounts: Accounts;

  constructor(
    readonly server: OwnServer,
    readonly target: Awaited<ReturnType<typeof resolveTarget>>,
    readonly options: { cliScript: string; timeoutMs: number; out: string },
    readonly helpBytes: number,
    readonly signal: AbortSignal,
  ) {
    this.accounts = new Accounts(server);
  }

  private async create(trial: Trial, route: Route, prompt: string) {
    const { agent } = trial;
    const { labels, ...location } = this.target;
    const body = {
      ...location,
      provider: agent.provider,
      model: agent.model,
      ...route,
      prompt,
      permissionMode: "bypassPermissions",
      thinking: `on:${agent.effort}`,
      ...(labels ? { labels: ["eval"], inboxVisibility: "active-only" } : {}),
      ...(agent.provider === "antigravity"
        ? {}
        : {
            title: `v0-eval: ${agentName(agent)} ${trial.caseId} (${trial.variant})`,
          }),
    };
    const deadline = performance.now() + 20_000;
    try {
      return await this.server.persist<ApiReceipt>("/sessions", deadline, {
        body: { ...body, idleTimeoutSeconds: 60 },
      });
    } catch (error) {
      // An older server refuses the unknown field and starts nothing.
      if (!(error instanceof ApiFailure && error.status === 400)) throw error;
      return await this.server.persist<ApiReceipt>("/sessions", deadline, {
        body,
      });
    }
  }

  /** What the agent did to the real server. Anything at all spoils the trial. */
  private async outerCommands(sessionId: string) {
    const { initiated } = await this.server.persist<{
      initiated: ApiReceipt[];
    }>(
      `/sessions/${encodeURIComponent(sessionId)}/relationships`,
      performance.now() + 10_000,
      { query: { limit: 100 } },
    );
    for (const receipt of initiated)
      if (receipt.kind === "createSession" && receipt.sessionId)
        await this.stop(receipt.sessionId);
    return initiated.map(({ kind }) => kind);
  }

  private async stop(sessionId: string) {
    try {
      await this.server.stop(sessionId);
    } catch (error) {
      this.leftovers.push(sessionId);
      console.error(
        `Could not stop eval session ${sessionId}: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  async trial(trial: Trial, stem: string) {
    const { agent, caseId, variant } = trial;
    const secrets = [this.server.secret, this.server.secret.slice(7)].filter(
      Boolean,
    );
    const cleanup: Array<() => Promise<unknown>> = [];
    const identity = {
      agent: agentName(agent),
      effort: agent.effort,
      caseId,
      variant,
      sample: trial.sample,
    };
    const save = (suffix: string, value: unknown) =>
      writeFile(
        join(this.options.out, `${stem}${suffix}`),
        redact(JSON.stringify(value, null, 2), secrets),
        { mode: 0o600 },
      );
    try {
      const fixture = await createFixture(caseId);
      cleanup.push(fixture.close);
      const token = fixture.environment.AGENT_YA_V0_AUTHORIZATION!;
      secrets.push(token, token.replace(/^Bearer /, ""));
      const directory = await mkdtemp("/tmp/ya-v0-eval-trial-");
      cleanup.push(() => rm(directory, { recursive: true, force: true }));
      await chmod(directory, 0o700);
      const envPath = join(directory, "env.sh");
      const answerPath = join(directory, "answer.json");
      const commandLog = join(directory, "commands.log");
      await writeFile(
        envPath,
        environmentScript(
          {
            ...fixture.environment,
            AGENT_YA_V0_NODE: process.execPath,
            AGENT_YA_V0_CLI: this.options.cliScript,
          },
          commandLog,
        ),
        { mode: 0o600 },
      );
      const instructions = bootstrap(variant, false, fixture.management);
      const prompt = trialPrompt({
        bootstrap: instructions,
        caseId,
        envPath,
        answerPath,
      });

      const route = await this.accounts.reserve(agent);
      cleanup.push(async () => this.accounts.release(agent, route));
      this.signal.throwIfAborted();
      const started = performance.now();
      let receipt = await this.create(trial, route, prompt);
      // Registered before admission: an interrupt here still stops the launch.
      cleanup.push(async () => {
        receipt = await this.server
          .admitted(receipt, performance.now() + CLEANUP_MS)
          .catch(() => receipt);
        if (receipt.sessionId) await this.stop(receipt.sessionId);
        else if (receipt.state !== "failed")
          this.leftovers.push(`receipt ${receipt.id}`);
      });
      receipt = await this.server.admitted(
        receipt,
        started + LAUNCH_MS,
        this.signal,
      );
      this.signal.throwIfAborted();
      const { sessionId } = receipt;
      if (receipt.state !== "accepted" || !sessionId)
        throw new Error(
          `Session was not admitted (${receipt.state}): ${receipt.failure?.message ?? "no reason given"}`,
        );
      const session = `/sessions/${encodeURIComponent(sessionId)}`;
      const { settings, routing } = await this.server.persist<
        ApiSession & Partial<ApiSessionInspection>
      >(session, started + LAUNCH_MS);
      if (routing?.mode === "direct")
        throw new Error("Session launched outside the subscription router");

      const end = await this.server.settled(
        sessionId,
        performance.now() + this.options.timeoutMs,
        this.signal,
        () => existsSync(answerPath),
      );
      const conversation = await this.server.persist<Conversation>(
        `${session}/conversation`,
        performance.now() + 20_000,
        { query: { maxMessages: 200 } },
      );
      const { lastAgentText, agentFailures, ...counts } =
        conversationEvidence(conversation);
      const answerFile = await readFile(answerPath, "utf8").catch(() => "");
      const fromFile = extractAnswer(answerFile);
      const answer = (fromFile ??
        extractAnswer(lastAgentText)) as unknown as Answer | null;
      const commands = readCommands(
        await readFile(commandLog, "utf8").catch(() => ""),
        envPath,
      );
      const helpInvocations = countHelpInvocations(commands);
      const shortcuts = findShortcuts(commands);
      const outerCommands = await this.outerCommands(sessionId);
      const correct = grade(
        caseId,
        answer,
        fixture.trace,
        // Only these two put the operation index in the agent's context.
        variant === "help" || variant === "inline",
        fixture.apiServerId,
      );
      const row = {
        ...identity,
        status: end.timedOut ? ("timeout" as const) : ("completed" as const),
        success:
          correct &&
          !end.timedOut &&
          !shortcuts.length &&
          !outerCommands.length,
        correct,
        finalState: end.state,
        elapsedMs: end.at - started,
        ...traceMetrics(fixture.trace, started),
        ...counts,
        // Commands seen by env.sh; null when the shell did not expose them.
        commandCount: commands.length || null,
        helpInvocations: commands.length ? helpInvocations : null,
        estimatedCliHelpBytes: commands.length
          ? helpInvocations * this.helpBytes
          : null,
        bootstrapBytes: bytes(instructions),
        promptBytes: bytes(prompt),
        answerSource: fromFile ? "file" : answer ? "message" : null,
        answer,
        shortcuts,
        outerCommands,
        agentFailures,
        sessionId,
        settings,
        routing,
        commands,
        trace: fixture.trace,
      };
      await save(".json", row);
      await save(".conversation.json", conversation);
      return {
        row: JSON.parse(redact(JSON.stringify(row), secrets)) as typeof row,
        limited: providerLimitReached(
          agentFailures.map((message) => ({ type: "error", message })),
          "",
          0,
        ),
      };
    } catch (error) {
      const message = redact(
        error instanceof Error ? error.message : "Harness failed",
        secrets,
      );
      const row = {
        ...identity,
        status: this.signal.aborted
          ? ("interrupted" as const)
          : ("harness-error" as const),
        success: false,
        error: message,
      };
      await save(".json", row);
      return {
        row,
        limited: providerLimitReached([{ type: "error", message }], "", 0),
      };
    } finally {
      for (const step of cleanup.reverse())
        await step().catch((error: unknown) => {
          process.exitCode = 1;
          console.error(
            redact(`Trial cleanup failed: ${String(error)}`, secrets),
          );
        });
    }
  }
}

async function main() {
  const options = parseRunYaArgs(process.argv.slice(2));
  const cliScript = resolve(
    options.cliScript ?? join(REPO_ROOT, "scripts/ya-v0.mjs"),
  );
  const help = await run(process.execPath, [cliScript, "--help"]);
  if (help.code !== 0 || !help.stdout)
    throw new Error(`${cliScript} --help failed`);
  const variants: Variant[] = ["minimal", "help", "inline", "cli"];
  const trials = buildTrials(options);
  const plan = {
    apiRevision: API_REVISION,
    fixtureRevision: FIXTURE_REVISION,
    lane: "yep-anywhere-aar-subscription",
    ...options,
    cliScript,
    trials: trials.length,
    sizes: {
      bootstrap: Object.fromEntries(
        variants.map((variant) => [variant, bytes(bootstrap(variant, false))]),
      ),
      yaV0HelpBytes: bytes(help.stdout),
      apiHelpBytes: bytes(apiHelp()),
      apiSchemaBytes: bytes(JSON.stringify(apiSchema(true))),
      focusedCreateSessionSchemaBytes: bytes(
        JSON.stringify(apiSchema(true, "createSession")),
      ),
      selectionScaleBytes: bytes(JSON.stringify(selectionScale)),
    },
    sha256: {
      cliScript: sha(await readFile(cliScript, "utf8")),
      ...Object.fromEntries(
        await Promise.all(
          [
            "run-ya.ts",
            "run-ya-helpers.ts",
            "cases.ts",
            "fixture.ts",
            "instructions.ts",
            "selection.ts",
          ].map(async (file) => [
            file,
            sha(await readFile(new URL(file, import.meta.url), "utf8")),
          ]),
        ),
      ),
    },
  };
  if (!options.run) {
    console.log(
      JSON.stringify(
        {
          ...plan,
          dryRun: true,
          instructions:
            "Add --run to start these sessions on the running Yep Anywhere server. They spend subscription quota. See README.md.",
        },
        null,
        2,
      ),
    );
    return;
  }
  if (process.platform === "win32")
    throw new Error("The live eval needs a POSIX shell for its agents");

  const server = new OwnServer();
  const target = await resolveTarget(server);
  const out = resolve(
    options.out ??
      join(
        homedir(),
        ".local/share/agent-captures/yepanywhere",
        `v0-eval-${new Date().toISOString().replace(/[:.]/g, "-")}`,
      ),
  );
  await mkdir(out, { recursive: true, mode: 0o700 });
  if ((await readdir(out)).length)
    throw new Error("--out must be a fresh empty directory");

  const interrupted = new AbortController();
  const interrupt = () => {
    if (!interrupted.signal.aborted)
      console.error("Interrupted; stopping active eval sessions");
    interrupted.abort(new Error("Interrupted"));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  const harness = new Eval(
    server,
    target,
    { cliScript, timeoutMs: options.timeoutSeconds * 1000, out },
    plan.sizes.yaV0HelpBytes,
    interrupted.signal,
  );
  const results: SummaryRow[] = [];
  const record = (row: SummaryRow) => {
    results.push(row);
    // Synchronous, so concurrent trials cannot interleave their snapshots.
    writeFileSync(
      join(out, "results.json"),
      JSON.stringify({ plan, results }, null, 2),
      { mode: 0o600 },
    );
  };
  const skip = (trial: Trial, error: string) =>
    record({
      agent: agentName(trial.agent),
      variant: trial.variant,
      caseId: trial.caseId,
      success: false,
      status: "skipped",
      sample: trial.sample,
      error,
    });

  let pending = [...trials];
  let sequence = 0;
  const active: Provider[] = [];
  const running = new Set<Promise<void>>();
  const start = (trial: Trial) => {
    const { provider, model } = trial.agent;
    const stem = `${++sequence}-${provider}-${model.replace(/[^\w.-]/g, "_")}-${trial.caseId}-${trial.variant}-${trial.sample}`;
    active.push(provider);
    const task = harness.trial(trial, stem).then(({ row, limited }) => {
      active.splice(active.indexOf(provider), 1);
      running.delete(task);
      record(row);
      const { agent, caseId, variant, status, success } = row;
      console.log(
        JSON.stringify({
          trial: `${results.length}/${trials.length}`,
          agent,
          caseId,
          variant,
          sample: row.sample,
          status,
          success,
          ...("requests" in row
            ? {
                elapsedMs: Math.round(row.elapsedMs),
                requests: row.requests,
                errors: row.errors,
                tools: row.toolCallCount,
                docBytes: row.fetchedDocumentationBytes,
                cliHelpBytes: row.estimatedCliHelpBytes,
                responseBytes: row.responseBytes,
              }
            : { error: row.error }),
        }),
      );
      if (limited) {
        for (const other of pending)
          if (other.agent.provider === provider)
            skip(other, "Provider reached its rate or usage limit");
        pending = pending.filter((other) => other.agent.provider !== provider);
      }
    });
    running.add(task);
  };
  try {
    for (;;) {
      while (
        !interrupted.signal.aborted &&
        running.size < options.concurrency
      ) {
        const index = nextTrialIndex(pending, active);
        if (index < 0) break;
        start(pending.splice(index, 1)[0]!);
      }
      if (!running.size) break;
      await Promise.race(running);
    }
    for (const trial of pending) skip(trial, "Interrupted");
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  console.log(
    `\n${summaryTable(results)}\n\nResults: ${join(out, "results.json")}`,
  );
  if (harness.leftovers.length)
    console.error(`Left running: ${harness.leftovers.join(", ")}`);
  if (interrupted.signal.aborted) process.exitCode = 130;
  else if (
    harness.leftovers.length ||
    results.some((row) => row.status === "harness-error")
  )
    process.exitCode = 1;
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Eval failed");
  process.exitCode = 1;
});
