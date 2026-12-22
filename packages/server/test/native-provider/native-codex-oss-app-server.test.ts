import { execFile } from "node:child_process";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  codexProviderKey,
  legacyGatewayServiceEntry,
  type GatewayService,
} from "@yep-anywhere/shared";
import type { CodexOSSProvider } from "../../src/sdk/providers/codex-oss.js";
import { normalizeSession } from "../../src/sessions/normalization.js";
import { nativeFixture } from "./fixture.js";
import { modelServer } from "./model-server.js";
import { providers } from "./selection.js";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../../", import.meta.url));

it.runIf(providers.includes("codex-oss"))(
  "streams reasoning and preserves native turn IDs across an unauthenticated gateway resume",
  // A concurrent local run reached the validator in 5.3s. Allow ~3x for both native launches and replay.
  { timeout: 15_000 },
  async () => {
    const model = "deepseek-v4-fixture";
    const liveModel = "deepseek-v4-fixture-live";
    const nextModel = "deepseek-v4-fixture-next";
    const followUpId = "22222222-2222-4222-8222-222222222222";
    const steerId = "33333333-3333-4333-8333-333333333333";
    const resumeId = "44444444-4444-4444-8444-444444444444";
    const resumeEndpoint = await modelServer("responses", {
      authOptional: true,
      catalogModel: nextModel,
    });
    const f = await nativeFixture("codex-oss", "gentle", {
      codexOssModel: model,
      codexOssEffortLevels: ["low", "high", "xhigh"],
      codexOssResumeUrl: resumeEndpoint.url,
      launch: { model: `owned::${model}`, effort: "xhigh" },
    }).catch(async (error) => {
      await resumeEndpoint.close();
      throw error;
    });
    try {
      const authPath = join(f.environment.CODEX_HOME!, "auth.json");
      expect(f.environment.OPENAI_API_KEY).toBeUndefined();
      await expect(access(authPath)).rejects.toMatchObject({ code: "ENOENT" });
      const first = await f.model.next();
      expect(first.body).toMatchObject({
        model,
        reasoning: { effort: "xhigh" },
      });
      expect(f.session.gatewayServiceId).toBe("owned");
      expect(
        (await f.session.supportedCommands!()).map((cmd) => cmd.name),
      ).toContain("compact");

      const reasoning = "Compare the options.";
      const reasoningId = `rs_${first.id}`;
      const thinking = (
        message: {
          type: string;
          uuid?: string;
          message?: {
            content?: string | { type: string; thinking?: string }[];
          };
        },
        text: string,
      ) =>
        message.type === "assistant" &&
        message.uuid === reasoningId &&
        Array.isArray(message.message?.content) &&
        message.message.content.some(
          (block) => block.type === "thinking" && block.thinking === text,
        );
      first.rawReasoning("Compare");
      await f.message(
        (message) =>
          message._isStreaming === true && thinking(message, "Compare"),
      );
      first.rawReasoning(" the options.");
      await f.message(
        (message) =>
          message._isStreaming === true && thinking(message, reasoning),
      );
      first.completeReasoning();
      await f.message(
        (message) => !message._isStreaming && thinking(message, reasoning),
      );
      first.finish("FIRST_LOCAL_REPLY");
      await f.idle();

      await f.session.setModel!(`owned::${liveModel}`);
      await f.session.setEffort!("medium");
      expect(
        f.proc.queueMessage({ text: "FOLLOW_UP", uuid: followUpId }).success,
      ).toBe(true);
      const followUp = await f.model.next();
      expect(followUp.body).toMatchObject({
        model: liveModel,
        reasoning: { effort: "low" },
      });
      expect(JSON.stringify(followUp.body.input)).toContain(
        "FIRST_LOCAL_REPLY",
      );
      expect(
        f.proc.queueMessage({
          text: "STEER_LOCAL",
          uuid: steerId,
          tempId: steerId,
          metadata: { deliveryIntent: "steer" },
        }).success,
      ).toBe(true);
      expect(await f.steerAccepted).toBe(true);
      followUp.tool("exec_command", {
        cmd: process.platform === "win32" ? "type notes.txt" : "cat notes.txt",
        workdir: f.project,
      });
      const afterTool = await f.model.next();
      expect(JSON.stringify(afterTool.body.input)).toContain(
        "OWNED_TOOL_CONTENT",
      );
      expect(JSON.stringify(afterTool.body.input)).toContain("STEER_LOCAL");
      afterTool.finish("FOLLOW_UP_LOCAL_REPLY");
      await f.idle();

      const nativeId = f.nativeId();
      await f.stop();
      const source = await f.source();
      const live = f.events.slice();
      await f.restart({
        resumeSessionId: nativeId,
        nativeResumeSource: source,
        model: `resume::${nextModel}`,
        thinking: { type: "disabled" },
        initialMessage: { text: "COLD_RESUME", uuid: resumeId },
      });
      const resumed = await resumeEndpoint.next(8_000).catch((error) => {
        const failures = f.events
          .filter((message) => message.type === "error")
          .map((message) => message.error);
        throw new Error(
          `${error.message}; errors=${JSON.stringify(failures)}; first gateway requests=${f.model.requests.length}`,
        );
      });
      expect(f.session.gatewayServiceId).toBe("resume");
      expect(f.nativeId()).toBe(nativeId);
      expect(resumed.body).toMatchObject({
        model: nextModel,
        reasoning: { effort: "none" },
      });
      expect(JSON.stringify(resumed.body.input)).toContain(
        "FOLLOW_UP_LOCAL_REPLY",
      );
      resumed.finish("RESUMED_LOCAL_REPLY");
      await f.idle();
      const liveAfterResume = f.events.slice(live.length);
      await f.stop();

      const history = await f.history();
      expect(history?.summary.provider).toBe("codex-oss");
      if (!history) throw Error("Missing native Codex rollout");
      const durable = normalizeSession(history).messages;
      expect(
        durable.filter((message) => thinking(message, reasoning)),
      ).toHaveLength(1);
      for (const [exchange, events, answer] of [
        [first, live, "FIRST_LOCAL_REPLY"],
        [afterTool, live, "FOLLOW_UP_LOCAL_REPLY"],
        [resumed, liveAfterResume, "RESUMED_LOCAL_REPLY"],
      ] as const) {
        const uuid = `msg_${exchange.id}`;
        for (const rows of [events, durable]) {
          expect(
            rows.filter(
              (message) =>
                message.uuid === uuid &&
                !message._isStreaming &&
                JSON.stringify(message.message?.content).includes(answer),
            ),
          ).toHaveLength(1);
        }
      }
      for (const uuid of [
        "11111111-1111-4111-8111-111111111111",
        followUpId,
        steerId,
        resumeId,
      ]) {
        expect(
          [...live, ...liveAfterResume].some(
            (message) => message.type === "user" && message.uuid === uuid,
          ),
        ).toBe(true);
        expect(durable.filter((message) => message.uuid === uuid)).toHaveLength(
          1,
        );
      }

      const validation = await exec(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/validate-jsonl.ts",
          "--codex",
          source.filePath!,
        ],
        { cwd: repo, env: f.environment },
      ).catch((error) => {
        throw new Error(error.stdout || error.stderr || error.message);
      });
      expect(validation.stdout).toMatch(/(\d+)\/\1 lines valid across 1 files/);
      expect(validation.stdout).not.toContain("Errors (");
      await expect(access(authPath)).rejects.toMatchObject({ code: "ENOENT" });
      for (const selection of [nextModel, undefined]) {
        await f.restart({
          resumeSessionId: nativeId,
          nativeResumeSource: await f.source(),
          model: selection,
          initialMessage: { text: "RESUME_ON_MODEL_GATEWAY" },
        });
        expect(f.session.gatewayServiceId).toBe("resume");
        const continued = await resumeEndpoint.next(5_000);
        expect(continued.model).toBe(nextModel);
        expect(f.nativeId()).toBe(nativeId);
        continued.finish("CONTINUED_GATEWAY_REPLY");
        await f.idle();
        await f.stop();
      }

      expect(f.errors).toEqual([]);
      expect(f.model.failures).toEqual([]);
      expect(resumeEndpoint.failures).toEqual([]);
    } finally {
      await f.close().finally(() => resumeEndpoint.close());
    }
  },
);

it.runIf(providers.includes("codex-oss"))(
  "clears explicit reasoning effort for Auto and for models without effort levels",
  { timeout: 15_000 },
  async () => {
    const model = "fixture-with-advertised-effort";
    const f = await nativeFixture("codex-oss", "gentle", {
      codexOssModel: model,
      codexOssAdvertisedEffort: ["low", "high", "xhigh"],
      launch: { effort: "xhigh" },
    });
    try {
      const initial = await f.model.next(5_000);
      expect(initial.body.reasoning).toMatchObject({ effort: "xhigh" });
      initial.finish("INITIAL_DONE");
      await f.idle();

      await f.session.setEffort!(undefined);
      expect(f.proc.queueMessage({ text: "USE_AUTO" }).success).toBe(true);
      const auto = await f.model.next(5_000);
      const autoReasoning = auto.body.reasoning;
      auto.finish("AUTO_DONE");
      await f.idle();

      await f.session.setEffort!("high");
      expect(f.proc.queueMessage({ text: "USE_HIGH" }).success).toBe(true);
      const high = await f.model.next(5_000);
      expect(high.body.reasoning).toMatchObject({ effort: "high" });
      high.finish("HIGH_DONE");
      await f.idle();

      const unsupported = "fixture-without-gateway-effort";
      await f.session.setModel!(`owned::${unsupported}`);
      expect(f.proc.queueMessage({ text: "USE_OTHER_MODEL" }).success).toBe(
        true,
      );
      const other = await f.model.next(5_000);
      expect(other.body.model).toBe(unsupported);
      const otherReasoning = other.body.reasoning;
      other.finish("OTHER_DONE");
      await f.idle();
      expect.soft(autoReasoning).not.toHaveProperty("effort");
      expect(otherReasoning).not.toHaveProperty("effort");
    } finally {
      await f.close();
    }
  },
);

it.runIf(providers.includes("codex-oss"))(
  "resumes a local fork and summarizes it with a colliding gateway catalog",
  { timeout: 15_000 },
  async () => {
    const f = await nativeFixture("codex-oss", "gentle", {
      codexOssLocal: true,
      launch: { model: undefined },
    });
    try {
      const initial = await f.model.next(5_000);
      expect(initial.body.model).toBe("gpt-oss:20b");
      initial.finish("INITIAL_DONE");
      await f.idle();
      const resumeSessionId = f.nativeId();
      await f.stop();

      await f.restart({
        resumeSessionId,
        nativeResumeSource: await f.source(),
        model: undefined,
        initialMessage: { text: "RESUME_DEFAULT_MODEL" },
      });
      const resumed = await f.model.next(5_000);
      expect(resumed.body.model).toBe("gpt-oss:20b");
      expect(f.nativeId()).toBe(resumeSessionId);
      resumed.finish("RESUMED_DONE");
      await f.idle();

      await f.stop();
      const source = await f.source();
      const provider = f.adapter as CodexOSSProvider;
      const fork = await provider.forkSession({
        nativeSessionId: source.native.id,
        nativeSource: source,
        cwd: f.project,
      });
      expect(fork.nativeSessionId).not.toBe(source.native.id);
      const nativeSource = {
        native: fork.native!,
        projectId: fork.transcriptProjectId!,
        filePath: fork.filePath!,
      };
      await f.restart({
        resumeSessionId: fork.nativeSessionId,
        nativeResumeSource: nativeSource,
        model: undefined,
        initialMessage: { text: "CONTINUE_LOCAL_FORK" },
      });
      const continued = await f.model.next(5_000);
      expect(continued.model).toBe("gpt-oss:20b");
      expect(JSON.stringify(continued.body.input)).toContain("RESUMED_DONE");
      continued.finish("LOCAL_FORK_DONE");
      await f.idle();
      expect(f.nativeId()).toBe(fork.nativeSessionId);
      await f.stop();

      const [header] = (await readFile(nativeSource.filePath, "utf8")).split(
        "\n",
      );
      expect(JSON.parse(header!).payload.history_base).toBeDefined();
      expect(fork.gatewayRoute).toEqual({
        serviceId: undefined,
        modelId: "gpt-oss:20b",
      });
      const gateway = await modelServer("responses", {
        authOptional: true,
        catalogModel: "gpt-oss:20b",
      });
      try {
        provider.setGatewayServices([
          {
            ...legacyGatewayServiceEntry(gateway.url),
            codexEnabled: true,
            effortLevels: ["low"],
          },
        ]);
        const gatewayRequest = gateway.next().then(() => {
          throw new Error("Local fork recap reached the gateway");
        });
        // Exercise both the fork's pinned route and a legacy unqualified request.
        for (const gatewayRoute of [fork.gatewayRoute, undefined]) {
          const summary = provider.generateSummary({
            purpose: "recap",
            strategy: "fork",
            generatorSessionId: fork.nativeSessionId,
            gatewayRoute,
            nativeSource,
            cwd: f.project,
            model: "gpt-oss:20b",
          });
          const recap = await Promise.race([
            f.model.next(5_000),
            gatewayRequest,
            summary.then(() => {
              throw new Error(
                "Local fork recap finished before the model request",
              );
            }),
          ]);
          expect(recap.body.model).toBe("gpt-oss:20b");
          expect(JSON.stringify(recap.body.input)).toContain("LOCAL_FORK_DONE");
          recap.finish("LOCAL_FORK_RECAP");
          await expect(summary).resolves.toEqual({ text: "LOCAL_FORK_RECAP" });
        }
        expect(gateway.requests).toEqual([]);
        expect(gateway.auxiliaryRequests).toEqual([]);
        expect(gateway.failures).toEqual([]);
      } finally {
        await gateway.close();
      }
    } finally {
      await f.close();
    }
  },
);

it.runIf(providers.includes("codex-oss"))(
  "forks a completed prefix into a keyed gateway and runs both summary strategies",
  // The pinned Linux run took 3.3s across the source, fork and helper launches.
  { timeout: 15_000 },
  async () => {
    const sourceKey = 'sk-native-oss-helpers-source "$fixture"';
    const targetKey = 'sk-native-oss-helpers-target "$fixture"';
    const model = "fixture-fork-source";
    const summaryModel = "gpt-6.1-sol";
    const target = await modelServer("responses", {
      requiredBearer: targetKey,
      catalogModel: summaryModel,
      rejectReasoningEffort: true,
    });
    const f = await nativeFixture("codex-oss", "gentle", {
      codexOssModel: model,
      gatewayApiKey: sourceKey,
      codexOssEffortLevels: ["medium", "high"],
      launch: { model: `owned::${model}` },
    }).catch(async (error) => {
      await target.close();
      throw error;
    });
    try {
      const provider = f.adapter as CodexOSSProvider;
      const service: GatewayService = {
        id: "target",
        label: "Target gateway",
        shortName: "target",
        url: target.url,
        apiKey: targetKey,
        enabled: true,
        autoStop: false,
        autoStopAfterSeconds: 0,
        codexEnabled: true,
        codexWireApi: "responses",
      };
      provider.setGatewayServices([
        {
          ...service,
          id: "owned",
          url: f.model.url,
          apiKey: sourceKey,
          effortLevels: ["medium", "high"],
        },
        service,
      ]);
      const first = await f.model.next(5_000);
      first.finish("RETAINED_PREFIX");
      await f.idle();
      expect(f.proc.queueMessage({ text: "DISCARDED_INPUT" }).success).toBe(
        true,
      );
      (await f.model.next(5_000)).finish("DISCARDED_REPLY");
      await f.idle();
      await f.stop();
      const source = await f.source();
      const original = await readFile(source.filePath, "utf8");

      const fork = await provider.forkSession({
        nativeSessionId: source.native.id,
        nativeSource: source,
        cwd: f.project,
        upToMessageId: `msg_${first.id}`,
        launchSettings: {
          permissionMode: "default",
          requestedModel: `target::${summaryModel}`,
          serviceTier: null,
          thinking: null,
          effort: "high",
        },
      });
      expect(fork.nativeSessionId).not.toBe(source.native.id);
      expect(fork.native).toMatchObject({
        id: fork.nativeSessionId,
        storageScope: source.native.storageScope,
      });
      expect(fork.transcriptProjectId).toBe(source.projectId);
      const forkHeader = JSON.parse(
        (await readFile(fork.filePath!, "utf8")).split("\n")[0]!,
      );
      expect(forkHeader.payload).toMatchObject({
        id: fork.nativeSessionId,
        model_provider: codexProviderKey({ ...service, id: "owned" }),
      });

      expect(fork.gatewayRoute).toEqual({
        serviceId: "target",
        modelId: summaryModel,
      });
      const summaryRequest = {
        purpose: "session-retitle",
        strategy: "fork",
        generatorSessionId: fork.nativeSessionId,
        gatewayRoute: fork.gatewayRoute,
        nativeSource: {
          native: fork.native!,
          projectId: fork.transcriptProjectId!,
          filePath: fork.filePath!,
        },
        cwd: f.project,
        model: summaryModel,
      } as const;
      const configPath = join(f.environment.CODEX_HOME!, "config.toml");
      const config = await readFile(configPath, "utf8");
      await writeFile(configPath, `model_reasoning_effort = "high"\n${config}`);
      const summary = provider.generateSummary(summaryRequest);
      const forkTurn = await Promise.race([
        target.next(5_000),
        summary.then(({ text }) => {
          throw new Error(`Helper finished before its model request: ${text}`);
        }),
      ]);
      expect(forkTurn.model).toBe(summaryModel);
      const input = JSON.stringify(forkTurn.body.input);
      expect(input).toContain("RETAINED_PREFIX");
      expect(input).not.toMatch(/DISCARDED_(INPUT|REPLY)/);
      expect(forkTurn.body.reasoning).not.toHaveProperty("effort");
      if (process.platform !== "win32") {
        const { stdout } = await exec("ps", ["-A", "-ww", "-o", "args="], {
          maxBuffer: 64 * 1024 * 1024,
        });
        const helpers = stdout
          .split("\n")
          .filter(
            (line) =>
              line.trimStart().startsWith(`${f.executable} app-server `) &&
              line.includes(
                `model_providers.ya_owned.base_url="${target.url}/v1"`,
              ),
          );
        expect(
          helpers.some((line) =>
            line.includes(
              'model_providers.ya_owned.env_key="CODEX_GATEWAY_API_KEY"',
            ),
          ),
        ).toBe(true);
        expect(
          helpers.some(
            (line) =>
              line.includes(sourceKey.split(" ")[0]!) ||
              line.includes(targetKey.split(" ")[0]!),
          ),
        ).toBe(false);
      }
      forkTurn.finish("Gateway fork title");
      await expect(summary).resolves.toEqual({ text: "Gateway fork title" });
      expect(await readFile(fork.filePath!, "utf8")).toContain(
        "Gateway fork title",
      );
      expect(await readFile(source.filePath, "utf8")).toBe(original);

      const recap = provider.generateSummary({
        purpose: "recap",
        strategy: "side-session",
        model: `owned::${model}`,
        recentAssistantText: ["RECENT_RECAP_INPUT"],
      });
      const recapTurn = await Promise.race([
        f.model.next(5_000),
        recap.then(({ text }) => {
          throw new Error(`Helper finished before its model request: ${text}`);
        }),
      ]);
      expect(recapTurn.body).toMatchObject({
        model,
        reasoning: { effort: "medium" },
      });
      expect(JSON.stringify(recapTurn.body.input)).toContain(
        "RECENT_RECAP_INPUT",
      );
      recapTurn.finish("Side-session recap");
      await expect(recap).resolves.toEqual({ text: "Side-session recap" });

      const stop = new AbortController();
      const cancelled = provider.generateSummary({
        ...summaryRequest,
        signal: stop.signal,
      });
      const held = await Promise.race([
        target.next(5_000),
        cancelled.then(({ text }) => {
          throw new Error(`Helper finished before cancellation: ${text}`);
        }),
      ]);
      stop.abort();
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
      await held.cancelled;
      await expect(
        access(join(f.environment.CODEX_HOME!, "auth.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(f.model.failures).toEqual([]);
      expect(target.failures).toEqual([]);
    } finally {
      await f.close().finally(() => target.close());
    }
  },
);
