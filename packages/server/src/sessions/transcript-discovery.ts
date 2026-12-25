import { isClaudeProviderName } from "@yep-anywhere/shared";
import type { SessionDiscoveryIndexRegistry } from "../indexes/index.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { CodexSessionScanner } from "../projects/codex-scanner.js";
import { decodeProjectId } from "../projects/paths.js";
import { getClaudeSandboxProjectDir } from "../session-sandbox.js";
import { createCodexSessionDiscoveryIndex } from "./codex-discovery.js";

/** The AppOptions values transcript discovery reads. */
interface TranscriptDiscoveryOptions {
  dataDir?: string;
  sessionDiscoveryIndexRegistry?: SessionDiscoveryIndexRegistry;
  sessionMetadataService?: SessionMetadataService;
}

interface TranscriptDiscoveryDeps {
  codexSessionsDir: string;
  effectiveDataDir: string;
}

/**
 * Where the scanner and the session readers look for transcripts: the Codex
 * rollout index of each sessions directory, and the private provider roots of
 * sandboxed Claude sessions.
 */
export function createTranscriptDiscovery(
  options: TranscriptDiscoveryOptions,
  { codexSessionsDir, effectiveDataDir }: TranscriptDiscoveryDeps,
) {
  const codexDiscoveryIndexes = new Map<
    string,
    NonNullable<ReturnType<typeof createCodexSessionDiscoveryIndex>>
  >();
  const getCodexDiscoveryIndex = (sessionsDir: string) => {
    const existing = codexDiscoveryIndexes.get(sessionsDir);
    if (existing) return existing;
    const created = createCodexSessionDiscoveryIndex(
      options.dataDir,
      sessionsDir,
      options.sessionDiscoveryIndexRegistry,
    );
    if (created) {
      codexDiscoveryIndexes.set(sessionsDir, created);
    }
    return created;
  };
  const codexDiscoveryIndex = getCodexDiscoveryIndex(codexSessionsDir);
  const codexScanner = new CodexSessionScanner(
    codexDiscoveryIndex
      ? { sessionsDir: codexSessionsDir, discoveryIndex: codexDiscoveryIndex }
      : { sessionsDir: codexSessionsDir },
  );
  // Sandboxed Claude sessions write their transcripts under the project's
  // private provider root (topics/session-sandboxing.md); every reader and
  // list of a project must include those directories.
  // Every project lookup asks; an indexed query finds those sessions.
  const claudeSandboxSessionDirs = (): Map<string, string[]> => {
    const byProject = new Map<string, string[]>();
    for (const metadata of options.sessionMetadataService?.getProjectWriteSandboxSessions() ??
      []) {
      if (
        !metadata.provider ||
        !isClaudeProviderName(metadata.provider) ||
        metadata.sandboxLevel !== "project-write" ||
        !metadata.sandboxStateKey ||
        !metadata.workingProjectId
      ) {
        continue;
      }
      let projectPath = metadata.sandboxProjectPath;
      if (!projectPath) {
        try {
          projectPath = decodeProjectId(metadata.workingProjectId);
        } catch {
          continue;
        }
      }
      const dir = getClaudeSandboxProjectDir({
        dataDir: effectiveDataDir,
        stateKey: metadata.sandboxStateKey,
        projectPath,
      });
      const dirs = byProject.get(metadata.workingProjectId) ?? [];
      if (!dirs.includes(dir)) dirs.push(dir);
      byProject.set(metadata.workingProjectId, dirs);
    }
    return byProject;
  };
  return { getCodexDiscoveryIndex, codexScanner, claudeSandboxSessionDirs };
}
