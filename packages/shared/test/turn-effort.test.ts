import { describe, expect, it } from "vitest";
import {
  effortOfThinkingOption,
  getModelEffortLevels,
  isThinkingOption,
  nativeModelEffort,
  resolveTurnEffort,
} from "../src/turn-effort.js";
import type { ModelInfo } from "../src/types.js";

const model: ModelInfo = {
  id: "model",
  name: "Model",
  defaultReasoningEffort: "high",
  supportedReasoningEfforts: [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ].map((reasoningEffort) => ({ reasoningEffort })),
};

describe("model-aware one-turn effort", () => {
  it("uses one UI Max for the highest native effort", () => {
    expect(getModelEffortLevels(model)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(nativeModelEffort("max", model)).toBe("ultra");
    expect(nativeModelEffort("xhigh", model)).toBe("xhigh");
    expect(
      nativeModelEffort("max", {
        ...model,
        supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }],
      }),
    ).toBe("xhigh");
  });
  it("steps through selectable levels and saturates", () => {
    expect(resolveTurnEffort("slow", "on:high", model)).toBe("on:xhigh");
    expect(resolveTurnEffort("fast", "on:max", model)).toBe("on:xhigh");
    expect(resolveTurnEffort("slow", "on:max", model)).toBe("on:max");
    expect(resolveTurnEffort("fast", "on:low", model)).toBe("on:low");
    expect(resolveTurnEffort("fast", "auto", model)).toBe("on:medium");
    expect(resolveTurnEffort("fastest", "on:max", model)).toBe("off");
    expect(resolveTurnEffort("slowest", "off", model)).toBe("on:max");
    expect(resolveTurnEffort("slow", "off", model)).toBe("on:low");
  });
  it("skips unsupported levels and rejects unknown defaults", () => {
    const sparse = {
      ...model,
      defaultReasoningEffort: undefined,
      supportedReasoningEfforts: [
        { reasoningEffort: "low" },
        { reasoningEffort: "high" },
      ],
    };
    expect(resolveTurnEffort("slow", "on:low", sparse)).toBe("on:high");
    expect(() => resolveTurnEffort("slow", "auto", sparse)).toThrow(
      "explicit supported effort",
    );
  });
});

describe("isThinkingOption", () => {
  it("accepts every wire thinking option", () => {
    for (const option of [
      "off",
      "auto",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "on:low",
      "on:medium",
      "on:high",
      "on:xhigh",
      "on:max",
    ]) {
      expect(isThinkingOption(option)).toBe(true);
    }
  });

  it("rejects other values", () => {
    for (const value of [
      "on",
      "on:",
      "on:auto",
      "on:ultra",
      "ultra",
      "HIGH",
      "",
      undefined,
      null,
      3,
      { thinking: "high" },
    ]) {
      expect(isThinkingOption(value)).toBe(false);
    }
  });
});

describe("effortOfThinkingOption", () => {
  it("reads the effort component and treats auto/off as none", () => {
    expect(effortOfThinkingOption("on:high")).toBe("high");
    expect(effortOfThinkingOption("max")).toBe("max");
    expect(effortOfThinkingOption("auto")).toBeUndefined();
    expect(effortOfThinkingOption("off")).toBeUndefined();
    expect(effortOfThinkingOption(undefined)).toBeUndefined();
  });
});

describe("Codex persistent effort handling", () => {
  it("ignores persistent in standard effort lists and keeps max mapped to ultra", () => {
    const model = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3-Astra",
      supportedReasoningEfforts: [
        { reasoningEffort: "low" },
        { reasoningEffort: "medium" },
        { reasoningEffort: "high" },
        { reasoningEffort: "xhigh" },
        { reasoningEffort: "max" },
        { reasoningEffort: "ultra" },
        { reasoningEffort: "persistent" },
      ],
    };
    expect(getModelEffortLevels(model)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(nativeModelEffort("max", model)).toBe("ultra");
  });
});
