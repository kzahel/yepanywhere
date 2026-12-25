import type { Config } from "./config.js";
import { getLogFilePath, getLogger } from "./logging/index.js";
import { detectClaudeCli } from "./sdk/cli-detection.js";

/** Log configuration for discoverability. */
export function logStartupConfig(config: Config): void {
  console.log(
    `[Config] Log file: ${getLogFilePath({ logDir: config.logDir, logFile: config.logFile })}`,
  );
  if (config.desktopRuntime) {
    console.log("[Config] Desktop runtime enabled");
  }
  if (config.codexCliPath) {
    console.log(`[Config] Codex CLI path: ${config.codexCliPath}`);
  }
  getLogger().info(
    {
      event: "summary_parser_worker_config",
      claudeSummaryParserWorkerMode: config.claudeSummaryParserWorkerMode,
      codexSummaryParserWorkerMode: config.codexSummaryParserWorkerMode,
      claudeSummaryParserWorkerEnv:
        process.env.CLAUDE_SUMMARY_PARSER_WORKER ?? null,
      codexSummaryParserWorkerEnv:
        process.env.CODEX_SUMMARY_PARSER_WORKER ?? null,
    },
    "SUMMARY_PARSER_WORKER: evaluated config",
  );
}

/** Check for Claude CLI (optional - warn if not found). */
export function reportClaudeCli(): void {
  const cliInfo = detectClaudeCli();
  if (cliInfo.found) {
    console.log(`Claude CLI found: ${cliInfo.path} (${cliInfo.version})`);
  } else {
    console.warn("Warning: Claude CLI not found.");
    console.warn("Claude Code sessions will not be available.");
    console.warn(
      process.platform === "win32"
        ? "Install: irm https://claude.ai/install.ps1 | iex"
        : "Install: curl -fsSL https://claude.ai/install.sh | bash",
    );
  }
}
