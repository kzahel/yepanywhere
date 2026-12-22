import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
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
  "resumes a local default-model thread with the local default",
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
    } finally {
      await f.close();
    }
  },
);
