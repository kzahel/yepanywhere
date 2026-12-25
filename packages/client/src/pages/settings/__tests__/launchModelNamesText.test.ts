import { describe, expect, it } from "vitest";
import {
  formatLaunchModelNames,
  parseLaunchModelNamesText,
} from "../launchModelNamesText";

describe("short model names as text", () => {
  it("reads back what it writes, and accepts loose spacing", () => {
    const names = {
      fast: { provider: "claude", model: "haiku" },
      sol: { provider: "codex" },
    } as const;
    expect(parseLaunchModelNamesText(formatLaunchModelNames(names))).toEqual({
      names,
    });
    expect(
      parseLaunchModelNamesText("\n Fast=claude   haiku \n\nsol = codex\n"),
    ).toEqual({ names });
  });

  it("names the first line that is wrong", () => {
    for (const line of [
      "fast claude haiku",
      "fast = nobody haiku",
      "fast = claude haiku now",
      "sol = claude opus",
    ])
      expect(parseLaunchModelNamesText(`sol = codex\n${line}`)).toEqual({
        badLine: 2,
      });
  });
});
