/**
 * Variables that make common tools fail instead of prompting. A provider that
 * runs commands on a terminal nobody watches would otherwise wait forever on
 * the prompt. None may answer yes on the user's behalf: npm's `true` would
 * install and run whatever package a bare `npx` names, `false` refuses it.
 * `CI` is left out on purpose: test runners and build tools change what they
 * do when it is set.
 */
const NONINTERACTIVE_DEFAULTS = {
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  GH_PROMPT_DISABLED: "1",
  PIP_NO_INPUT: "1",
  NPM_CONFIG_YES: "false",
  SSH_ASKPASS_REQUIRE: "never",
} as const;

/**
 * Fill in the defaults for names that neither `env` nor `overrides` mentions,
 * even with an empty string or, in `overrides`, `undefined` to remove one. Call
 * it before applying `overrides`.
 */
export function applyNoninteractiveDefaults(
  env: NodeJS.ProcessEnv,
  overrides: Readonly<NodeJS.ProcessEnv> = {},
  platform: NodeJS.Platform = process.platform,
): void {
  const mentioned = [...Object.keys(env), ...Object.keys(overrides)];
  const upperCased = new Set(mentioned.map((name) => name.toUpperCase()));
  const exact = new Set(mentioned);
  for (const [name, value] of Object.entries(NONINTERACTIVE_DEFAULTS)) {
    // Windows ignores case in every name, and npm in its own everywhere.
    const names =
      platform === "win32" || name.startsWith("NPM_CONFIG_")
        ? upperCased
        : exact;
    if (!names.has(name)) env[name] = value;
  }
}
