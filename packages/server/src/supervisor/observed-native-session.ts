import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import {
  type NativeSessionRef,
  isYaSessionId,
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  toUrlProjectId,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { readCwdFromSessionFile } from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { resolveAntigravityObservedWrite } from "../sessions/antigravity-writer-evidence.js";
import { readClaudeCatalogHead } from "../sessions/claude-summary.js";
import { readCodexRolloutMetadata } from "../sessions/codex-discovery.js";
import { resolveCopilotObservedWrite } from "../sessions/copilot-observed-write.js";
import type { SessionReaderFactory } from "../sessions/types.js";
import type { ExternalSessionTrackerOptions } from "./ExternalSessionTracker.js";
import { filedProjectId } from "../metadata/session-working-project.js";

type ObservedSessionResolver = NonNullable<
  ExternalSessionTrackerOptions["resolveObservedSession"]
>;
type ObservedFileEvent = Parameters<ObservedSessionResolver>[0];
type CodexDiscoveryIndex = Parameters<
  typeof readCodexRolloutMetadata
>[0]["discoveryIndex"];

interface ObservedSessionDeps {
  sessionMetadataService?: SessionMetadataService;
  scanner: ProjectScanner;
  readerFactory: SessionReaderFactory;
  codexSessionsDir: string;
  getCodexDiscoveryIndex: (sessionsDir: string) => CodexDiscoveryIndex;
}

/** What a transcript file says about the native session that owns it. */
interface NativeSource {
  nativeId: string;
  cwd?: string;
  createdAt?: string;
}

function claudeNativeSource(file: string): NativeSource | null {
  const filename = basename(file);
  return filename.endsWith(".jsonl") && !filename.startsWith("agent-")
    ? { nativeId: filename.slice(0, -6) }
    : null;
}

/** Null for a file outside the sessions directory and for a subagent rollout. */
async function codexNativeSource(
  file: string,
  scope: string,
  getDiscoveryIndex: (sessionsDir: string) => CodexDiscoveryIndex,
): Promise<NativeSource | null> {
  const suffix = relative(scope, file);
  if (
    !suffix ||
    suffix === ".." ||
    suffix.startsWith(`..${sep}`) ||
    isAbsolute(suffix)
  )
    return null;
  const meta = await readCodexRolloutMetadata({
    sessionsDir: scope,
    filePath: file,
    discoveryIndex: getDiscoveryIndex(scope),
  });
  if (!meta || meta.isSubagent) return null;
  return { nativeId: meta.id, cwd: meta.cwd, createdAt: meta.timestamp };
}

/** The transcript's real path and the native session it belongs to. */
async function locateNativeSource(
  event: ObservedFileEvent,
  provider: "claude" | "codex",
  signal: AbortSignal,
  { codexSessionsDir, getCodexDiscoveryIndex }: ObservedSessionDeps,
): Promise<{
  file: string;
  native: NativeSessionRef;
  source: NativeSource;
} | null> {
  const file = await realpath(event.path).catch(() => null);
  if (!file || signal.aborted) return null;
  const scope =
    provider === "claude"
      ? dirname(file)
      : await realpath(event.nativeStorageScope ?? codexSessionsDir).catch(
          () => null,
        );
  if (!scope || signal.aborted) return null;
  const source =
    provider === "claude"
      ? claudeNativeSource(file)
      : await codexNativeSource(file, scope, getCodexDiscoveryIndex);
  if (!source || !isYaSessionId(source.nativeId) || signal.aborted) return null;
  const native = nativeSessionRef(
    provider,
    scope,
    parseNativeSessionId(source.nativeId),
  );
  return { file, native, source };
}

/** Whether the project's own reader resolves the native session to `file`. */
async function readerSelectsFile(
  reader: ReturnType<SessionReaderFactory>,
  native: NativeSessionRef,
  file: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (
    reader.observeNativeSessionFile &&
    !(await reader.observeNativeSessionFile(native, file, signal))
  )
    return false;
  if (signal.aborted) return false;
  const selectedFile = await reader.getSessionFilePath?.(native.id);
  if (signal.aborted || !selectedFile) return false;
  const selectedPath = await realpath(selectedFile).catch(() => null);
  return !signal.aborted && selectedPath === file;
}

/**
 * Translates a native file event into the public session it belongs to,
 * before Supervisor ownership and external-decay joins
 * (topics/session-ownership.md#native-file-ingress-and-ya-ownership).
 * Antigravity first tells YA's own `agy` writes from another program's.
 * `undefined` keeps the tracker's legacy path; `null` is not evidence.
 */
export function createObservedSessionResolver(
  deps: ObservedSessionDeps,
): ObservedSessionResolver {
  const { scanner, readerFactory } = deps;
  const options = { sessionMetadataService: deps.sessionMetadataService };
  return async (event, signal) => {
    if (event.provider === "copilot")
      return resolveCopilotObservedWrite(
        event,
        signal,
        deps.sessionMetadataService,
      );
    if (event.provider === "antigravity")
      return resolveAntigravityObservedWrite(event, signal, {
        sessionMetadataService: deps.sessionMetadataService,
        scanner,
      });
    const { provider } = event;
    if (provider !== "claude" && provider !== "codex") return undefined;
    if (event.fileType !== "session" || event.changeType === "delete")
      return null;
    const located = await locateNativeSource(event, provider, signal, deps);
    if (!located) return null;
    const { file, native, source } = located;
    const identities = options.sessionMetadataService?.identities;
    if (!identities) return undefined;
    let identity = identities.lookupNative(native);
    if (!identity && !identities.canDiscoverNative(native)) return null;
    let projectId: UrlProjectId;
    if (identity) {
      projectId = identity.projectId;
    } else {
      if (identities.resolveYa(parseYaSessionId(native.id))) return null;
      // Explicit native discovery, using bounded physical source
      // evidence before a legacy public id can enter ownership joins.
      const cwd = source.cwd ?? (await readCwdFromSessionFile(file));
      if (!cwd || !isAbsolute(cwd) || signal.aborted) return null;
      projectId = toUrlProjectId(cwd);
    }
    const project = await scanner.getOrCreateProject(projectId);
    if (!project || signal.aborted) return null;
    const reader = readerFactory(
      { ...project, provider: identity?.provider ?? provider },
      native,
    );
    if (!(await readerSelectsFile(reader, native, file, signal))) return null;
    if (!identity) {
      const createdAt =
        source.createdAt ??
        (await readClaudeCatalogHead(file)).createdAt ??
        event.timestamp;
      if (signal.aborted) return null;
      identity = identities.adoptDiscoveredBatch([
        {
          native,
          provider,
          legacyProvider: options.sessionMetadataService?.getProvider(
            native.id,
          ),
          projectId: project.id,
          createdAt,
        },
      ])[0];
      if (!identity) return null;
    }
    return {
      sessionId: identity.sessionId,
      provider: identity.provider,
      projectId: filedProjectId(
        options.sessionMetadataService,
        options.sessionMetadataService?.getMetadata(identity.sessionId),
        identity.projectId,
      ),
    };
  };
}
