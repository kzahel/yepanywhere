/**
 * Variables that make common tools fail instead of prompting. A provider that
 * runs commands on a terminal nobody watches would otherwise wait forever on
 * the prompt. `CI` is left out on purpose: test runners and build tools change
 * what they do when it is set.
 */
const NONINTERACTIVE_DEFAULTS = {
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  GH_PROMPT_DISABLED: "1",
  PIP_NO_INPUT: "1",
  NPM_CONFIG_YES: "true",
  SSH_ASKPASS_REQUIRE: "never",
} as const;

/**
 * Fill in the defaults that `env` does not already set, even to an empty
 * string. Names compare without case: npm reads `npm_config_yes` as the same
 * setting, and Windows does so for every variable.
 */
export function applyNoninteractiveDefaults(env: NodeJS.ProcessEnv): void {
  const present = new Set(
    Object.keys(env)
      .filter((name) => env[name] !== undefined)
      .map((name) => name.toUpperCase()),
  );
  for (const [name, value] of Object.entries(NONINTERACTIVE_DEFAULTS))
    if (!present.has(name)) env[name] = value;
}
