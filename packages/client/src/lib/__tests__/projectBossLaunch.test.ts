import type { NewSessionDefaults, ProviderInfo } from "@yep-anywhere/shared";
import { expect, it } from "vitest";
import {
  projectBossFormSearch,
  projectBossLaunchOptions,
} from "../projectBossLaunch";

const providers = [
  {
    name: "claude",
    displayName: "Claude",
    installed: true,
    authenticated: true,
    enabled: true,
    models: [
      { id: "opus", name: "Opus" },
      { id: "sonnet", name: "Sonnet" },
    ],
  },
] as ProviderInfo[];
const defaults: NewSessionDefaults = {
  provider: "claude",
  permissionMode: "acceptEdits",
  providers: {
    claude: {
      model: "sonnet",
      serviceTier: "priority",
      thinkingMode: "on",
      effortLevel: "medium",
    },
  },
};
const options = (launch: NewSessionDefaults | undefined) =>
  projectBossLaunchOptions({ launch, defaults, providers, version: null });

it("takes what the boss settings leave out from new-session defaults", () => {
  expect(options({ provider: "claude" })).toMatchObject({
    provider: "claude",
    model: "sonnet",
    serviceTier: "priority",
    thinking: "on:medium",
    mode: "acceptEdits",
  });
  const chosen = options({
    provider: "claude",
    permissionMode: "plan",
    providers: {
      claude: { model: "opus", thinkingMode: "on", effortLevel: "high" },
    },
  });
  expect(chosen).toMatchObject({
    model: "opus",
    thinking: "on:high",
    mode: "plan",
  });
  // The tier was chosen for the other model.
  expect(chosen).not.toHaveProperty("serviceTier");
});

it("substitutes nothing for a provider or model that is not offered", () => {
  expect(options(undefined)).toBeNull();
  expect(options({ provider: "codex" })).toBeNull();
  expect(
    options({ provider: "claude", providers: { claude: { model: "gone" } } }),
  ).toBeNull();
});

it("opens the form with the saved choices", () => {
  expect(
    projectBossFormSearch("p1", {
      provider: "claude",
      permissionMode: "plan",
      providers: { claude: { model: "opus", thinkingMode: "auto" } },
    }),
  ).toBe(
    "projectId=p1&provider=claude&model=opus&thinking=auto&permissionMode=plan",
  );
});
