import { expect, test } from "vitest";
import { AntigravitySessionConfig } from "../../../src/sdk/providers/antigravity-session-config.js";
import type { AntigravityRuntime } from "../../../src/sdk/providers/antigravity-runtime.js";

const LEVELS = ["low", "medium", "high"];

function configOptions(model: string, effort: string | undefined) {
  return [
    {
      id: "model",
      currentValue: model,
      options: ["flash", "pro"].map((value) => ({ value })),
    },
    {
      id: "thought_level",
      currentValue: effort,
      options: LEVELS.map((value) => ({ value })),
    },
  ];
}

/** A session on `flash`, whose peer carries the effort across models. */
function session(options: { effort?: string; routed?: string[] } = {}) {
  let model = "flash";
  let { effort } = options;
  const calls: string[] = [];
  const runtime: Pick<AntigravityRuntime, "call"> = {
    call: async (
      _method: string,
      { configId, value }: { configId: string; value: string },
    ) => {
      calls.push(`${configId}=${value}`);
      if (configId === "model") model = value;
      else effort = value;
      // The reply crosses a JSON-RPC pipe, so the caller names its type.
      return JSON.parse(
        JSON.stringify({ configOptions: configOptions(model, effort) }),
      );
    },
  };
  const config = new AntigravitySessionConfig(
    runtime,
    "session",
    { configOptions: configOptions(model, effort) },
    ["flash", "pro"].map((id) => ({ id, name: id, supportsEffort: true })),
    options.routed?.map((id) => ({ id, name: id })),
    () => undefined,
  );
  return { config, calls };
}

test("an explicit effort follows a model switch and Auto restores the model's own level", async () => {
  const { config, calls } = session({ effort: "medium" });
  await config.selectThinking(undefined, "high", false);
  await config.selectModel("pro", false);
  expect(config.model).toBe("pro");
  // Cleared first, so `pro` is observed at the Auto level it inherits.
  expect(calls).toEqual([
    "thought_level=high",
    "thought_level=medium",
    "model=pro",
    "thought_level=high",
  ]);
  calls.length = 0;
  await config.selectThinking(undefined, undefined, true);
  await config.selectModel("default", false);
  expect(calls).toEqual(["thought_level=medium", "model=flash"]);
});

test("a level announced with another model becomes that model's Auto level", async () => {
  const { config, calls } = session({ effort: "medium" });
  const update = (model: string, effort: string) => ({
    sessionUpdate: "config_option_update",
    configOptions: configOptions(model, effort),
  });
  expect(config.observe(update("pro", "low"))).toBe(true);
  expect(config.model).toBe("pro");
  await config.selectThinking(undefined, "high", false);
  await config.selectThinking(undefined, undefined, true);
  expect(calls).toEqual(["thought_level=high", "thought_level=low"]);
  expect(config.observe({ sessionUpdate: "usage_update" })).toBe(false);
});

test("refuses a model outside the catalog or the routed selection, and an unknown Auto level", async () => {
  const { config, calls } = session({ routed: ["flash"] });
  for (const model of ["missing", "pro"])
    await expect(config.selectModel(model, false)).rejects.toThrow(
      `Antigravity does not offer model "${model}"`,
    );
  expect(calls).toEqual([]);
  await config.selectThinking(undefined, "high", false);
  await expect(
    config.selectThinking(undefined, undefined, true),
  ).rejects.toThrow('Cannot restore default thinking level for model "flash"');
});

test("a failed change neither blocks the next one nor leaves input held", async () => {
  const { config } = session({ effort: "medium" });
  const failed = config.serialize(async () => {
    throw new Error("refused");
  });
  const next = config.serialize(() => config.selectModel("pro", false));
  expect(config.pending).toBe(true);
  await expect(failed).rejects.toThrow("refused");
  await next;
  expect(config.pending).toBe(false);
  expect(config.model).toBe("pro");
});
