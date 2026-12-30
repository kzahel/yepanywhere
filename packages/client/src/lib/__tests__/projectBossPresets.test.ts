import type { ProjectBossPreset } from "@yep-anywhere/shared";
import { expect, it } from "vitest";
import {
  launchFromPreset,
  presetFromLaunch,
  presetText,
} from "../projectBossPresets";

const PRESETS: ProjectBossPreset[] = [
  { provider: "claude" },
  { provider: "claude", model: "haiku", thinking: "off" },
  { provider: "codex", model: "gpt-6", thinking: "on:xhigh" },
  { provider: "codex", thinking: "auto" },
];

it("keeps a preset's choices through the launch fields", () => {
  for (const preset of PRESETS)
    expect(presetFromLaunch(launchFromPreset(preset))).toEqual(preset);
});

it("names a preset by what it starts", () => {
  const text = (preset: ProjectBossPreset) =>
    presetText(
      preset,
      [
        {
          name: "codex",
          displayName: "Codex",
          models: [{ id: "gpt-6", name: "GPT-6" }],
        },
      ] as never,
      ((key: string) => key) as never,
    );
  expect(text(PRESETS[2]!)).toMatch(/^Codex · GPT-6 · \S/);
  // A provider this server no longer lists still has a readable row.
  expect(text(PRESETS[1]!)).toBe(
    "claude · haiku · modelSettingsThinkingOffLabel",
  );
});
