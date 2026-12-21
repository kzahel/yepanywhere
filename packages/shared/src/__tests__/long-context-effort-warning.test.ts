import { describe, expect, it } from "vitest";
import {
  DEFAULT_LONG_CONTEXT_EFFORT_WARNING_TOKENS,
  parseLongContextEffortWarningSettings,
  shouldWarnLongContextEffortChange,
} from "../long-context-effort-warning.js";

const enabled = {
  providers: { claude: true, codex: true },
  thresholdTokens: 5000,
};

describe("parseLongContextEffortWarningSettings", () => {
  it("defaults to Claude and Codex at the default threshold", () => {
    expect(parseLongContextEffortWarningSettings(undefined)).toEqual({
      providers: { claude: true, codex: true },
      thresholdTokens: DEFAULT_LONG_CONTEXT_EFFORT_WARNING_TOKENS,
    });
  });

  it("keeps only checked known providers and a non-negative integer threshold", () => {
    expect(
      parseLongContextEffortWarningSettings({
        providers: { claude: false, pi: true },
        thresholdTokens: 0,
      }),
    ).toEqual({ providers: { pi: true }, thresholdTokens: 0 });
    expect(
      parseLongContextEffortWarningSettings({ providers: { nope: true } }),
    ).toBeNull();
    expect(
      parseLongContextEffortWarningSettings({ thresholdTokens: -1 }),
    ).toBeNull();
    expect(
      parseLongContextEffortWarningSettings({ thresholdTokens: 12.5 }),
    ).toBeNull();
    expect(
      parseLongContextEffortWarningSettings({ thresholdTokens: 750_000 }),
    ).toEqual({ providers: {}, thresholdTokens: 750_000 });
  });
});

describe("shouldWarnLongContextEffortChange", () => {
  const base = {
    provider: "claude" as const,
    model: "opus",
    contextTokens: 120_000,
    currentThinking: "on:high" as const,
    nextThinking: "on:max" as const,
    settings: enabled,
  };

  it("warns for an enabled provider at or above the threshold", () => {
    expect(shouldWarnLongContextEffortChange(base)).toBe(true);
    expect(
      shouldWarnLongContextEffortChange({ ...base, contextTokens: 5000 }),
    ).toBe(true);
  });

  it("stays quiet below the threshold or with no known prompt size", () => {
    expect(
      shouldWarnLongContextEffortChange({ ...base, contextTokens: 4999 }),
    ).toBe(false);
    expect(
      shouldWarnLongContextEffortChange({ ...base, contextTokens: undefined }),
    ).toBe(false);
  });

  it("stays quiet when the effort component does not change", () => {
    expect(
      shouldWarnLongContextEffortChange({ ...base, nextThinking: "on:high" }),
    ).toBe(false);
    expect(
      shouldWarnLongContextEffortChange({
        ...base,
        currentThinking: "auto",
        nextThinking: "off",
      }),
    ).toBe(false);
  });

  it("counts auto or off to an explicit effort as a change", () => {
    expect(
      shouldWarnLongContextEffortChange({ ...base, currentThinking: "auto" }),
    ).toBe(true);
    expect(
      shouldWarnLongContextEffortChange({ ...base, nextThinking: "off" }),
    ).toBe(true);
  });

  it("respects the per-provider checkboxes and a missing setting", () => {
    expect(shouldWarnLongContextEffortChange({ ...base, provider: "pi" })).toBe(
      false,
    );
    expect(
      shouldWarnLongContextEffortChange({ ...base, settings: undefined }),
    ).toBe(false);
    expect(
      shouldWarnLongContextEffortChange({
        ...base,
        settings: { providers: {}, thresholdTokens: 0 },
      }),
    ).toBe(false);
  });

  it("stays quiet on measured models whose cache survives an effort change", () => {
    for (const model of [
      "claude-opus-5-5",
      "claude-opus-5-5[1m]",
      "claude-opus-5-5-20260801",
      "claude-opus-5-6",
      "claude-sonnet-5-6[1m]",
    ]) {
      expect(shouldWarnLongContextEffortChange({ ...base, model })).toBe(false);
    }
  });

  it("still warns on other Claude models or an unresolved alias", () => {
    for (const model of ["claude-sonnet-5", "claude-sonnet-5-5", "opus"]) {
      expect(shouldWarnLongContextEffortChange({ ...base, model })).toBe(true);
    }
  });

  it("warns on Codex only for older models without in-place effort updates", () => {
    const codex = { ...base, provider: "codex" as const };
    for (const model of [
      "gpt-5.6-sol",
      "gpt-5.4",
      "gpt-5.3-codex",
      "gpt-5",
      "gpt-daybreak-blue-latest",
      "GPT-5.6-Terra",
    ]) {
      expect(shouldWarnLongContextEffortChange({ ...codex, model })).toBe(true);
    }
    for (const model of [
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-7-sol",
      "gpt-50",
    ]) {
      expect(shouldWarnLongContextEffortChange({ ...codex, model })).toBe(
        false,
      );
    }
    expect(
      shouldWarnLongContextEffortChange({ ...codex, model: undefined }),
    ).toBe(true);
  });
});
