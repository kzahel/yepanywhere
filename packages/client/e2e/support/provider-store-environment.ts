import { join } from "node:path";

/**
 * Native provider stores under a fixture's own home. A fixture's `HOME` moves
 * only the defaults: a store named in the developer's shell would still be
 * discovered, and its real sessions listed. These are the paths the defaults
 * resolve to, so naming them changes nothing else.
 */
export function isolatedProviderStores(home: string): NodeJS.ProcessEnv {
  const gemini = join(home, ".gemini");
  const data = join(home, ".local", "share");
  return {
    ANTIGRAVITY_SESSIONS_DIR: join(gemini, "antigravity-cli", "conversations"),
    COPILOT_SESSIONS_DIR: join(home, ".copilot", "session-state"),
    GEMINI_HOME: gemini,
    GROK_SESSIONS_DIR: join(home, ".grok", "sessions"),
    OPENCODE_STORAGE_DIR: join(data, "opencode", "storage"),
    PI_SESSIONS_DIR: join(home, ".pi", "agent", "sessions"),
    XDG_DATA_HOME: data,
    // With GEMINI_HOME this selects the profile `agy` starts in.
    CLOUD_CODE_URL: undefined,
  };
}
