import {
  MCP_APP_EXTENSION_ID,
  MCP_APP_EXTENSION_SETTINGS,
} from "@yep-anywhere/shared";
import type { CodexAppServerClient } from "./codex-app-server-client.js";
import { log } from "./codex-log.js";
import type {
  InitializeCapabilities,
  SkillsListParams,
  SkillsListResponse,
} from "./codex-protocol/index.js";
import {
  type CodexSessionSkillInventory,
  CodexTimeoutError,
} from "./codex-session-state.js";

export function codexInitializeParams(
  experimentalApiEnabled: boolean,
  clientName: string,
  mcpAppViews = false,
): {
  clientInfo: { name: string; title: null; version: string };
  capabilities: Pick<
    InitializeCapabilities,
    "experimentalApi" | "extensions"
  > | null;
} {
  return {
    clientInfo: {
      name: clientName,
      title: null,
      version: "dev",
    },
    capabilities: experimentalApiEnabled
      ? {
          experimentalApi: true,
          // Codex forwards these to every MCP server it connects, which is
          // how a server learns it may offer UI-bearing tools.
          ...(mcpAppViews
            ? {
                extensions: {
                  [MCP_APP_EXTENSION_ID]: MCP_APP_EXTENSION_SETTINGS,
                },
              }
            : {}),
        }
      : null,
  };
}

export async function initializeCodexAppServer(
  appServer: CodexAppServerClient,
  createParams: (
    experimental: boolean,
  ) => ReturnType<typeof codexInitializeParams>,
): Promise<boolean> {
  try {
    await appServer.request<{ userAgent: string }>(
      "initialize",
      createParams(true),
    );
    return true;
  } catch (error) {
    log.info(
      {
        event: "codex_experimental_api_unavailable",
        error: error instanceof Error ? error.message : String(error),
      },
      "Codex initialize with experimentalApi failed; retrying without capabilities",
    );
    await appServer.request<{ userAgent: string }>(
      "initialize",
      createParams(false),
    );
    return false;
  }
}

/**
 * Reload the skill inventory, marking it stale when Codex cannot list skills.
 * With `timeoutMs`, an unanswered request throws and leaves it unchanged.
 */
export async function refreshCodexSkills(
  appServer: CodexAppServerClient,
  cwd: string,
  inventory: CodexSessionSkillInventory,
  forceReload: boolean,
  timeoutMs?: number,
): Promise<void> {
  try {
    const result = await appServer.request<SkillsListResponse>(
      "skills/list",
      { cwds: [cwd], forceReload } satisfies SkillsListParams,
      timeoutMs,
    );
    inventory.skills = result.data.flatMap((entry) => entry.skills);
    inventory.stale = false;
  } catch (error) {
    if (error instanceof CodexTimeoutError) throw error;
    inventory.stale = true;
    log.debug(
      {
        error: error instanceof Error ? error.message : String(error),
        cwd,
      },
      "Codex skill inventory is unavailable",
    );
  }
}
