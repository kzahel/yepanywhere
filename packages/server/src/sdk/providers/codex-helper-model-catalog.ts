import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tomlString } from "@yep-anywhere/shared";
import type { CodexProviderHost } from "./codex-provider-host.js";

/**
 * Even with no turn effort, Codex can use the bundled default for a matching
 * model slug. Give only this helper a catalog that describes the selected
 * endpoint's model without a default effort.
 */
export async function withCodexHelperModelWithoutEffort<T>(
  host: CodexProviderHost,
  model: string,
  contextWindow: number | undefined,
  run: (host: CodexProviderHost) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "ya-codex-helper-"));
  try {
    const path = join(directory, "models.json");
    await writeFile(
      path,
      JSON.stringify({
        models: [
          {
            slug: model,
            display_name: model,
            base_instructions: "",
            supported_reasoning_levels: [],
            supports_reasoning_summary_parameter: false,
            shell_type: "unified_exec",
            visibility: "list",
            supported_in_api: true,
            priority: 0,
            support_verbosity: false,
            truncation_policy: { mode: "bytes", limit: 10_000 },
            context_window: contextWindow ?? 272_000,
            experimental_supported_tools: [],
          },
        ],
      }),
    );
    return await run({
      ...host,
      appServerArgs: [
        ...(host.appServerArgs ?? []),
        "-c",
        `model_catalog_json=${tomlString(path)}`,
      ],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
