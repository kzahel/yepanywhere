import type { ProviderChildRelationshipService } from "./ProviderChildRelationshipService.js";
import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import {
  isClaudeProviderName,
  fromUrlProjectId,
  parseNativeSessionId,
  nativeSessionFamily,
  type NativeSessionId,
  type NativeSessionRef,
  type ProviderName,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import {
  resolveNativeSessionRef,
  selectStoredIdentity,
  SessionIdentityConflict,
  type SessionIdentity,
  type SessionIdentityStore,
  type SessionIdentityLookup,
  type DiscoveredSessionIdentity,
} from "./SessionIdentityStore.js";
import type {
  ISessionIndexService,
  SessionIndexListOptions,
} from "../indexes/types.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import {
  GROK_SESSIONS_DIR,
  COPILOT_SESSIONS_DIR,
  PI_SESSIONS_DIR,
  canonicalizeProjectPath,
  encodeProjectId,
  getProjectIdentityKey,
} from "../projects/paths.js";
import type { Project, SessionSummary } from "../supervisor/types.js";
import { CodexSessionReader } from "./codex-reader.js";
import { antigravitySessionsDir } from "../sdk/providers/antigravity-runtime.js";
import { GrokSessionReader } from "./grok-reader.js";
import { OPENCODE_STORAGE_DIR } from "./opencode-reader.js";
import { PiSessionReader } from "./pi-reader.js";
import { ClaudeSessionReader } from "./reader.js";
import {
  followClaudeRelocation,
  reportWithheldObservation,
} from "./claude-relocation.js";
import type { SummaryParserWorkerMode } from "./summary-parser-worker-protocol.js";
import {
  type GetSessionSummaryOptions,
  type ISessionReader,
  type SessionReaderFactory,
  type SessionListSummary,
  toSessionListSummary,
} from "./types.js";

type ProviderGroup =
  | "claude"
  | "codex"
  | "opencode"
  | "grok"
  | "pi"
  | "antigravity"
  | "copilot";
const SESSION_LIST_READ_BATCH_SIZE = 8;

export interface ProviderProjectCatalog {
  codexPaths: Set<string>;
}

export interface ProviderResolutionDeps {
  providerChildRelationships?: ProviderChildRelationshipService;
  signal?: AbortSignal;
  identities?: SessionIdentityStore;
  getRecordedProvider?: (sessionId: string) => ProviderName | undefined;
  /** The other folders whose sessions are listed together with this one's. */
  foldersBeside?: (projectId: UrlProjectId) => readonly string[];
  /** Opens one of those, also when only its transcripts are left. */
  openFolder?: (projectId: UrlProjectId) => Promise<Project | null>;
  readerFactory: SessionReaderFactory;
  sessionIndexService?: ISessionIndexService;
  codexScanner?: Pick<CodexSessionScanner, "getSessionProjectPath">;
  codexSessionsDir?: string;
  codexReaderFactory?: (projectPath: string) => ISessionReader;
  grokSessionsDir?: string;
  grokReaderFactory?: (projectPath: string) => GrokSessionReader;
  piSessionsDir?: string;
  piReaderFactory?: (projectPath: string) => PiSessionReader;
  claudeSummaryParserWorkerMode?: SummaryParserWorkerMode;
  codexSummaryParserWorkerMode?: SummaryParserWorkerMode;
}

export interface SessionSource {
  provider: ProviderName;
  reader: ISessionReader;
  sessionDir: string;
  kind:
    | "primary"
    | "codex"
    | "opencode"
    | "grok"
    | "pi"
    | "antigravity"
    | "copilot";
}

export interface ResolvedSessionSource {
  source: SessionSource;
  nativeSessionId: NativeSessionId;
  native?: NativeSessionRef;
}

export interface ResolvedSessionSummary extends ResolvedSessionSource {
  summary: SessionSummary;
}

export interface ResolvedSessionListSummary extends ResolvedSessionSource {
  summary: SessionListSummary;
}

/** Legacy reads cannot create an alias for another stored public resource. */
export async function resolveLegacySessionSource(
  source: SessionSource,
  sessionId: string,
  project: Project,
  deps: ProviderResolutionDeps,
  options?: {
    allowMissingNativeProof?: boolean;
    nativeRef?: NativeSessionRef | null;
  },
): Promise<ResolvedSessionSource | null> {
  if (deps.signal?.aborted) return null;
  const nativeSessionId = parseNativeSessionId(sessionId);
  // Unmigrated reader shapes retain their existing legacy boundary. Qualified
  // native readers expose their actual scope, including merged private roots.
  const native = deps.identities
    ? options && "nativeRef" in options
      ? options.nativeRef
      : await source.reader.getNativeSessionRef?.(nativeSessionId)
    : undefined;
  if (deps.signal?.aborted) return null;
  if (
    deps.identities &&
    source.reader.getNativeSessionRef &&
    !native &&
    !options?.allowMissingNativeProof
  )
    return null;
  if (native) {
    if (
      native.id !== nativeSessionId ||
      native.family !== nativeSessionFamily(source.provider)
    )
      return null;
    if (native.family === "claude" && source.reader.getSessionFilePath) {
      const file = await source.reader.getSessionFilePath(nativeSessionId);
      const physical = file ? await realpath(file).catch(() => null) : null;
      if (
        deps.signal?.aborted ||
        !physical ||
        basename(physical) !== `${nativeSessionId}.jsonl`
      )
        return null;
    }
    if (deps.identities && !deps.identities.canDiscoverNative(native))
      return null;
    const owner = deps.identities?.lookupNative(native);
    if (
      owner &&
      (owner.sessionId !== sessionId || owner.projectId !== project.id)
    )
      return null;
  }
  if (
    !native &&
    deps.identities?.hasPendingNativeFamily(
      nativeSessionFamily(source.provider),
    )
  )
    return null;
  const selected = native
    ? {
        ...source,
        reader: deps.readerFactory(
          { ...project, provider: source.provider },
          native,
        ),
        sessionDir: native.storageScope,
      }
    : source;
  return { source: selected, nativeSessionId, ...(native ? { native } : {}) };
}

/** A public lookup either resolves its exact stored source or stays legacy. */
export function boundSessionSource(
  project: Project,
  sessionId: string,
  deps: ProviderResolutionDeps,
  lookup?: SessionIdentityLookup,
):
  | {
      source: SessionSource;
      nativeSessionId: NativeSessionId;
      projectId: UrlProjectId;
      native: NativeSessionRef;
    }
  | null
  | undefined {
  if (deps.signal?.aborted) return null;
  const identity = selectStoredIdentity(sessionId, lookup, (id) =>
    deps.identities?.resolveYa(id),
  );
  if (identity && identity.sessionId !== sessionId)
    throw new Error("Resolved identity does not match the public session");
  if (!identity) return undefined;
  if (!identity.native) return null;
  return {
    native: identity.native,
    nativeSessionId: identity.native.id,
    projectId: identity.projectId,
    source: {
      provider: identity.provider,
      reader: deps.readerFactory(
        {
          ...project,
          id: identity.projectId,
          path: fromUrlProjectId(identity.projectId),
          provider: identity.provider,
        },
        identity.native,
      ),
      sessionDir: identity.native.storageScope,
      kind: "primary",
    },
  };
}

/** Native indexes retain native keys. Only the application projection adopts. */
async function publicSessionSummaries<T extends SessionListSummary>(
  sessions: T[],
  source: SessionSource,
  deps: ProviderResolutionDeps,
): Promise<T[]> {
  const store = deps.identities;
  const claude = isClaudeProviderName(source.provider);
  if (
    !store ||
    !(
      claude ||
      source.provider === "codex" ||
      source.provider === "codex-oss" ||
      ((source.provider === "opencode" ||
        source.provider === "pi" ||
        source.provider === "grok" ||
        source.provider === "antigravity") &&
        source.reader.getNativeSessionRef !== undefined)
    )
  )
    return sessions;
  const result = [...sessions];
  const matchesProject = (saved: UrlProjectId, listed: UrlProjectId) => {
    if (saved === listed) return true;
    if (!claude) return false;
    try {
      return (
        getProjectIdentityKey(fromUrlProjectId(saved)) ===
        getProjectIdentityKey(fromUrlProjectId(listed))
      );
    } catch {
      return false;
    }
  };
  const project = (position: number, identity: SessionIdentity) => {
    result[position] = {
      ...sessions[position]!,
      id: identity.sessionId,
      provider: identity.provider,
      projectId: identity.projectId,
    };
  };
  const excluded = new Set<number>();
  const candidates: DiscoveredSessionIdentity[] = [];
  const positions: number[] = [];
  for (
    let offset = 0;
    offset < sessions.length;
    offset += SESSION_LIST_READ_BATCH_SIZE
  ) {
    const batch = await Promise.all(
      sessions
        .slice(offset, offset + SESSION_LIST_READ_BATCH_SIZE)
        .map(async (summary, index) => {
          const nativeSessionId = parseNativeSessionId(summary.id);
          const native = source.reader.getNativeSessionRef
            ? await source.reader.getNativeSessionRef(nativeSessionId)
            : await resolveNativeSessionRef(
                source.provider,
                source.sessionDir,
                nativeSessionId,
              );
          if (deps.signal?.aborted) return null;
          if (!native && source.reader.getNativeSessionRef) {
            // A stale native cache row cannot become a public-id guess after
            // the source disappears or its qualified reader is retired.
            excluded.add(offset + index);
            return null;
          }
          if (!native) return null;
          const position = offset + index;
          const provider = summary.provider ?? source.provider;
          const bound = store.lookupNative(native);
          if (bound) {
            // A transcript in another project's folder still belongs to its
            // saved project. Windows spelling variants share one project.
            if (!matchesProject(bound.projectId, summary.projectId)) {
              excluded.add(position);
              return null;
            }
            if (native.family === "claude" && isClaudeProviderName(provider)) {
              project(position, bound);
              return null;
            }
          }
          return {
            position,
            input: {
              native,
              provider,
              legacyProvider: deps.getRecordedProvider?.(summary.id),
              projectId: summary.projectId,
              createdAt: summary.createdAt ?? summary.updatedAt,
            },
          };
        }),
    );
    for (const entry of batch) {
      if (!entry) continue;
      candidates.push(entry.input);
      positions.push(entry.position);
    }
  }
  if (deps.signal?.aborted) return [];
  const observations = claude
    ? store.observeDiscoveredBatch(candidates)
    : store.adoptDiscoveredBatch(candidates);
  for (const [index, observation] of observations.entries()) {
    const position = positions[index]!;
    const identity =
      observation instanceof SessionIdentityConflict
        ? await followClaudeRelocation(
            candidates[index]!.native,
            store,
            deps.signal,
            candidates[index]!.provider,
          )
        : observation;
    if (deps.signal?.aborted) return [];
    if (
      !identity ||
      !matchesProject(identity.projectId, sessions[position]!.projectId)
    ) {
      excluded.add(position);
      continue;
    }
    project(position, identity);
  }
  return result.filter((_, index) => !excluded.has(index));
}

export interface NativeSessionProject {
  provider: ProviderName;
  projectPath: string;
}

function normalizeProviderGroup(
  provider: ProviderName | string | undefined,
): ProviderGroup | null {
  if (!provider) return null;
  if (provider === "codex" || provider === "codex-oss") return "codex";
  if (provider === "opencode") return "opencode";
  if (isClaudeProviderName(provider)) return "claude";
  if (provider === "grok" || provider === "grok-acp") return "grok";
  if (provider === "antigravity") return "antigravity";
  if (provider === "pi") return "pi";
  if (provider === "copilot") return "copilot";
  return null;
}

export async function findNativeSessionProjectAcrossProviders(
  sessionId: string,
  deps: ProviderResolutionDeps,
  preferredProvider?: ProviderName | string,
): Promise<NativeSessionProject | null> {
  const preferredGroup = normalizeProviderGroup(preferredProvider);
  const groups: ProviderGroup[] = preferredGroup
    ? preferredGroup === "codex" ||
      preferredGroup === "grok" ||
      preferredGroup === "pi"
      ? [preferredGroup]
      : []
    : ["codex", "grok", "pi"];
  const matches: NativeSessionProject[] = [];

  for (const group of groups) {
    let projectPath: string | null = null;
    if (group === "codex") {
      projectPath = deps.codexScanner
        ? await deps.codexScanner.getSessionProjectPath(sessionId)
        : deps.codexSessionsDir
          ? await new CodexSessionReader({
              sessionsDir: deps.codexSessionsDir,
            }).getSessionProjectPath(sessionId)
          : null;
    } else if (group === "grok") {
      projectPath = deps.grokSessionsDir
        ? await new GrokSessionReader({
            sessionsDir: deps.grokSessionsDir,
          }).getSessionProjectPath(sessionId)
        : null;
    } else if (group === "pi") {
      projectPath = deps.piSessionsDir
        ? await new PiSessionReader({
            sessionsDir: deps.piSessionsDir,
          }).getSessionProjectPath(sessionId)
        : null;
    }
    if (projectPath) {
      matches.push({
        provider: group,
        projectPath: canonicalizeProjectPath(projectPath),
      });
    }
  }

  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function mayHaveCodexSessions(
  project: Project,
  catalog?: ProviderProjectCatalog,
): boolean {
  if (catalog) {
    return catalog.codexPaths.has(canonicalizeProjectPath(project.path));
  }
  return normalizeProviderGroup(project.provider) === "claude";
}

function mayHaveGrokSessions(_project: Project): boolean {
  // Grok sessions are keyed by cwd under ~/.grok/sessions, so the reader's
  // project-path filter is the real membership test. Include it for every
  // provider group so mixed-provider projects survive YA restarts.
  return true;
}

function mayHavePiSessions(_project: Project): boolean {
  // pi sessions are keyed by cwd under ~/.pi/agent/sessions, so the reader's
  // project-path filter is the real membership test. Include it for every
  // provider group so pi sessions survive YA restarts (mirrors Grok).
  return true;
}

function mayHaveOpenCodeSessions(_project: Project): boolean {
  // OpenCode sessions live under its own storage keyed by a project whose
  // worktree is the cwd; the reader matches that worktree, so its project-path
  // filter is the real membership test. Include it for every provider group so
  // OpenCode sessions appear (and resume) in any project that has them, even
  // when YA's primary provider for the project is Claude/Codex/etc.
  return true;
}

function createClaudeSource(
  project: Project,
  deps: ProviderResolutionDeps,
): SessionSource {
  return {
    provider: project.provider,
    reader: deps.readerFactory(project),
    sessionDir: project.sessionDir,
    kind: "primary",
  };
}

function createCodexSource(
  project: Project,
  deps: ProviderResolutionDeps,
): SessionSource | null {
  const reader =
    deps.codexReaderFactory?.(project.path) ??
    (deps.codexSessionsDir
      ? new CodexSessionReader({
          sessionsDir: deps.codexSessionsDir,
          projectPath: project.path,
          summaryParserWorkerMode: deps.codexSummaryParserWorkerMode,
        })
      : null);
  if (!reader) return null;
  return {
    provider: "codex",
    reader,
    sessionDir: deps.codexSessionsDir ?? project.sessionDir,
    kind: "codex",
  };
}

function createGrokSource(
  project: Project,
  deps: ProviderResolutionDeps,
): SessionSource | null {
  const reader =
    deps.grokReaderFactory?.(project.path) ??
    new GrokSessionReader({
      sessionsDir: deps.grokSessionsDir ?? GROK_SESSIONS_DIR,
      projectPath: project.path,
    });
  return {
    provider: "grok",
    reader,
    sessionDir: deps.grokSessionsDir ?? GROK_SESSIONS_DIR,
    kind: "grok",
  };
}

function createPiSource(
  project: Project,
  deps: ProviderResolutionDeps,
): SessionSource {
  const reader =
    deps.piReaderFactory?.(project.path) ??
    new PiSessionReader({
      sessionsDir: deps.piSessionsDir ?? PI_SESSIONS_DIR,
      projectPath: project.path,
    });
  return {
    provider: "pi",
    reader,
    sessionDir: deps.piSessionsDir ?? PI_SESSIONS_DIR,
    kind: "pi",
  };
}

function createOpenCodeSource(
  project: Project,
  deps: ProviderResolutionDeps,
): SessionSource {
  return {
    provider: "opencode",
    reader: deps.readerFactory({ ...project, provider: "opencode" }),
    // Use OpenCode's own storage dir (not the project's Claude-style dir) so the
    // session-index cache key is distinct from the Claude source for the same
    // project — otherwise the two would collide on (sessionDir, projectId).
    sessionDir: OPENCODE_STORAGE_DIR,
    kind: "opencode",
  };
}

function buildCandidateGroups(
  project: Project,
  preferredProvider: ProviderName | string | undefined,
  catalog?: ProviderProjectCatalog,
): ProviderGroup[] {
  const groups: ProviderGroup[] = [];
  const pushGroup = (group: ProviderGroup | null) => {
    if (!group || groups.includes(group)) return;
    groups.push(group);
  };

  const preferredGroup = normalizeProviderGroup(preferredProvider);
  const projectGroup = normalizeProviderGroup(project.provider);

  pushGroup(preferredGroup);
  pushGroup(projectGroup);
  // Like Grok/pi/OpenCode, the reader's project-path filter over the retained
  // native catalog is the membership test; it starts no Antigravity process.
  pushGroup("antigravity");

  if (mayHaveCodexSessions(project, catalog)) {
    pushGroup("codex");
  }
  if (mayHaveGrokSessions(project)) {
    pushGroup("grok");
  }
  if (mayHavePiSessions(project)) {
    pushGroup("pi");
  }
  if (project.sessionCountsByProvider?.copilot) {
    pushGroup("copilot");
  }
  if (mayHaveOpenCodeSessions(project)) {
    pushGroup("opencode");
  }

  return groups;
}

function getSourceForGroup(
  project: Project,
  deps: ProviderResolutionDeps,
  group: ProviderGroup,
): SessionSource | null {
  switch (group) {
    case "copilot":
      return {
        provider: "copilot",
        kind: "copilot",
        sessionDir: COPILOT_SESSIONS_DIR,
        reader: deps.readerFactory({ ...project, provider: "copilot" }),
      };
    case "antigravity":
      return {
        provider: "antigravity",
        kind: "antigravity",
        sessionDir: antigravitySessionsDir(),
        reader: deps.readerFactory({ ...project, provider: "antigravity" }),
      };
    case "claude":
      return createClaudeSource(project, deps);
    case "opencode":
      return createOpenCodeSource(project, deps);
    case "codex":
      return createCodexSource(project, deps);
    case "grok":
      return createGrokSource(project, deps);
    case "pi":
      return createPiSource(project, deps);
  }
}

export function getSessionSources(
  project: Project,
  deps: ProviderResolutionDeps,
  preferredProvider?: ProviderName | string,
  catalog?: ProviderProjectCatalog,
  allowedGroups?: ReadonlySet<string>,
): SessionSource[] {
  const sources: SessionSource[] = [];
  for (const group of buildCandidateGroups(
    project,
    preferredProvider,
    catalog,
  )) {
    if (allowedGroups && !allowedGroups.has(group)) continue;
    const source = getSourceForGroup(project, deps, group);
    if (!source) continue;
    if (
      sources.some(
        (existing) =>
          existing.kind === source.kind &&
          existing.sessionDir === source.sessionDir,
      )
    ) {
      continue;
    }
    sources.push(source);
  }
  return sources;
}

/**
 * Selects the session source for one named provider, so a caller that knows
 * which provider recorded a session reads it with that provider's reader.
 * Returns null when the name belongs to no provider group, or when the group's
 * reader is unavailable here; never substitutes another provider's reader.
 */
export function getSessionSourceForProvider(
  project: Project,
  deps: ProviderResolutionDeps,
  provider: ProviderName | string,
): SessionSource | null {
  const group = normalizeProviderGroup(provider);
  if (!group) return null;
  return getSourceForGroup(project, deps, group);
}

function filterActiveSessions(
  sessions: SessionSummary[],
  options?: SessionIndexListOptions,
): SessionSummary[] {
  const activeAfterMs = options?.activeAfterMs;
  if (activeAfterMs === undefined) {
    return sessions;
  }
  return sessions.filter(
    (session) => Date.parse(session.updatedAt) >= activeAfterMs,
  );
}

function filterActiveSessionListSummaries(
  sessions: SessionListSummary[],
  options?: SessionIndexListOptions,
): SessionListSummary[] {
  const activeAfterMs = options?.activeAfterMs;
  if (activeAfterMs === undefined) {
    return sessions;
  }
  return sessions.filter(
    (session) => Date.parse(session.updatedAt) >= activeAfterMs,
  );
}

async function listSessionsForSource(
  project: Project,
  source: SessionSource,
  deps: ProviderResolutionDeps,
  options?: SessionIndexListOptions,
): Promise<SessionSummary[]> {
  if (!deps.sessionIndexService) {
    return filterActiveSessions(
      await source.reader.listSessions(project.id),
      options,
    );
  }

  let sessions = await deps.sessionIndexService.getSessionsWithCache(
    source.sessionDir,
    project.id,
    source.reader,
    options,
  );

  if (
    source.kind === "primary" &&
    normalizeProviderGroup(project.provider) === "claude"
  ) {
    for (const dir of project.mergedSessionDirs ?? []) {
      const mergedReader = new ClaudeSessionReader({
        sessionDir: dir,
        summaryParserWorkerMode: deps.claudeSummaryParserWorkerMode,
      });
      const merged = await deps.sessionIndexService.getSessionsWithCache(
        dir,
        project.id,
        mergedReader,
        options,
      );
      sessions = [...sessions, ...merged];
    }
  }

  return sessions;
}

async function listSessionListSummariesForSource(
  project: Project,
  source: SessionSource,
  deps: ProviderResolutionDeps,
  options?: SessionIndexListOptions,
): Promise<SessionListSummary[]> {
  const listReader = source.reader.getSessionListSummary;
  if (!listReader || !source.reader.listSessionFiles) {
    return (await listSessionsForSource(project, source, deps, options)).map(
      toSessionListSummary,
    );
  }

  const sessionFiles = await source.reader.listSessionFiles(
    source.sessionDir,
    options,
  );
  const summaries: SessionListSummary[] = [];

  for (
    let offset = 0;
    offset < sessionFiles.length;
    offset += SESSION_LIST_READ_BATCH_SIZE
  ) {
    const batch = await Promise.all(
      sessionFiles
        .slice(offset, offset + SESSION_LIST_READ_BATCH_SIZE)
        .map(async (entry) => {
          const cached =
            deps.sessionIndexService && !entry.sharedFilePath
              ? await deps.sessionIndexService.getCachedSessionSummary(
                  source.sessionDir,
                  project.id,
                  entry.sessionId,
                  source.reader,
                )
              : null;
          if (
            cached &&
            !(
              (cached.provider === "codex" ||
                cached.provider === "codex-oss") &&
              cached.asyncQuestions === undefined
            )
          ) {
            return toSessionListSummary(cached);
          }
          return listReader.call(
            source.reader,
            entry.sessionId,
            project.id,
            cached ? toSessionListSummary(cached) : undefined,
          );
        }),
    );
    for (const summary of batch) {
      if (summary) {
        summaries.push(summary);
      }
    }
  }

  const activeSummaries = filterActiveSessionListSummaries(summaries, options);
  activeSummaries.sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  return activeSummaries;
}

/**
 * Each of these ids' transcripts in one folder, by any provider and of any
 * age. One whose transcript is bound to another public id is not named by it.
 */
export async function folderTranscripts(
  project: Project,
  ids: readonly string[],
  deps: ProviderResolutionDeps,
  catalog?: ProviderProjectCatalog,
): Promise<Map<string, Set<string>>> {
  const wanted = new Set(ids);
  const found = new Map<string, Set<string>>();
  // Codex is asked for even when the project does not say it has any.
  for (const source of getSessionSources(project, deps, "codex", catalog)) {
    if (deps.signal?.aborted) return found;
    const { reader } = source;
    const family = nativeSessionFamily(source.provider);
    const add = (id: string, transcript: string) => {
      if (
        deps.identities
          ?.lookupViewerNative(family, parseNativeSessionId(id))
          .some((identity) => identity.sessionId !== id)
      )
        return;
      const transcripts = found.get(id) ?? new Set();
      found.set(id, transcripts.add(transcript));
    };
    // Claude's folder is its store, where one file is found without a listing.
    if (family !== "claude" && reader.listSessionFiles) {
      for (const file of await reader.listSessionFiles(source.sessionDir))
        if (wanted.has(file.sessionId)) add(file.sessionId, file.filePath);
      continue;
    }
    for (
      let offset = 0;
      offset < ids.length;
      offset += SESSION_LIST_READ_BATCH_SIZE
    )
      await Promise.all(
        ids
          .slice(offset, offset + SESSION_LIST_READ_BATCH_SIZE)
          .map(async (id) => {
            const native = await reader.getNativeSessionRef?.(
              parseNativeSessionId(id),
            );
            if (native)
              add(id, JSON.stringify([native.family, native.storageScope]));
          }),
      );
  }
  return found;
}

/**
 * The ids among these that also name a transcript in another folder whose
 * sessions are listed with this one's. Nothing says which is meant, and
 * binding one would settle it by the order folders and providers are read in
 * (topics/project-paths.md § A worktree's sessions are listed under its
 * project).
 */
async function idsSharedBeside(
  project: Project,
  ids: readonly string[],
  deps: ProviderResolutionDeps,
  catalog?: ProviderProjectCatalog,
): Promise<ReadonlySet<string>> {
  const shared = new Set<string>();
  const { openFolder } = deps;
  const beside = openFolder ? (deps.foldersBeside?.(project.id) ?? []) : [];
  if (!openFolder || beside.length === 0 || ids.length === 0) return shared;
  for (const path of beside) {
    const folder = await openFolder(encodeProjectId(path));
    if (!folder) continue;
    const others = await folderTranscripts(folder, ids, deps, catalog);
    if (others.size === 0) continue;
    // Two folders can have one store; a file in both is one transcript.
    const own = await folderTranscripts(
      project,
      [...others.keys()],
      deps,
      catalog,
    );
    for (const [id, transcripts] of others)
      if ([...transcripts].some((file) => !own.get(id)?.has(file)))
        shared.add(id);
  }
  return shared;
}

/** Every provider's rows for one folder, by public id. */
async function listPublicSessions<T extends SessionListSummary>(
  project: Project,
  deps: ProviderResolutionDeps,
  catalog: ProviderProjectCatalog | undefined,
  read: (source: SessionSource) => Promise<T[]>,
): Promise<T[]> {
  const listed: Array<{ source: SessionSource; sessions: T[] }> = [];
  for (const source of getSessionSources(project, deps, undefined, catalog))
    listed.push({ source, sessions: await read(source) });
  const folded = Boolean(deps.foldersBeside?.(project.id).length);
  const unbound = ({ source, sessions }: (typeof listed)[number]) =>
    (folded ? sessions : [])
      .map(({ id }) => id)
      .filter(
        (id) =>
          !deps.identities?.lookupViewerNative(
            nativeSessionFamily(source.provider),
            parseNativeSessionId(id),
          ).length,
      );
  const shared = await idsSharedBeside(
    project,
    [...new Set(listed.flatMap(unbound))],
    deps,
    catalog,
  );
  const rows = new Map<string, T>();
  for (const entry of listed) {
    const { source } = entry;
    const withheld = new Set(
      shared.size ? unbound(entry).filter((id) => shared.has(id)) : [],
    );
    for (const id of withheld) {
      const native = await source.reader.getNativeSessionRef?.(
        parseNativeSessionId(id),
      );
      if (native && deps.identities)
        reportWithheldObservation(
          deps.identities,
          native,
          "transcript-copies-ambiguous",
          [],
        );
    }
    for (const session of await publicSessionSummaries(
      entry.sessions.filter(({ id }) => !withheld.has(id)),
      source,
      deps,
    ))
      if (!rows.has(session.id)) rows.set(session.id, session);
  }
  return [...rows.values()];
}

export function listSessionsAcrossProviders(
  project: Project,
  deps: ProviderResolutionDeps,
  catalog?: ProviderProjectCatalog,
  options?: SessionIndexListOptions,
): Promise<SessionSummary[]> {
  return listPublicSessions(project, deps, catalog, (source) =>
    listSessionsForSource(project, source, deps, options),
  );
}

export function listSessionListSummariesAcrossProviders(
  project: Project,
  deps: ProviderResolutionDeps,
  catalog?: ProviderProjectCatalog,
  options?: SessionIndexListOptions,
): Promise<SessionListSummary[]> {
  return listPublicSessions(project, deps, catalog, (source) =>
    listSessionListSummariesForSource(project, source, deps, options),
  );
}

export async function findSessionListSummaryAcrossProviders(
  project: Project,
  sessionId: string,
  projectId: UrlProjectId,
  deps: ProviderResolutionDeps,
  preferredProvider?: ProviderName | string,
  lookup?: SessionIdentityLookup,
): Promise<ResolvedSessionListSummary | null> {
  const bound = boundSessionSource(project, sessionId, deps, lookup);
  if (bound === null) return null;
  // An absent stored identity retains the explicit legacy native lookup.
  const nativeSessionId =
    bound?.nativeSessionId ?? parseNativeSessionId(sessionId);
  const nativeProjectId = bound?.projectId ?? projectId;
  const projectSummary = <T extends SessionListSummary>(summary: T): T =>
    bound
      ? { ...summary, id: sessionId, provider: bound.source.provider }
      : summary;
  for (const candidate of bound
    ? [bound.source]
    : getSessionSources(project, deps, preferredProvider)) {
    const legacy = bound
      ? undefined
      : await resolveLegacySessionSource(
          candidate,
          sessionId,
          { ...project, id: nativeProjectId },
          deps,
        );
    if (legacy === null) continue;
    const source = legacy?.source ?? candidate;
    if (source.reader.getSessionListSummary) {
      const cachedSummary = deps.sessionIndexService
        ? await deps.sessionIndexService.getCachedSessionSummary(
            source.sessionDir,
            nativeProjectId,
            nativeSessionId,
            source.reader,
          )
        : null;
      if (
        cachedSummary &&
        !(
          (cachedSummary.provider === "codex" ||
            cachedSummary.provider === "codex-oss") &&
          cachedSummary.asyncQuestions === undefined
        )
      ) {
        return {
          source,
          nativeSessionId,
          ...((bound?.native ?? legacy?.native)
            ? { native: bound?.native ?? legacy?.native }
            : {}),
          summary: projectSummary(toSessionListSummary(cachedSummary)),
        };
      }

      const summary = await source.reader.getSessionListSummary(
        nativeSessionId,
        nativeProjectId,
        cachedSummary ? toSessionListSummary(cachedSummary) : undefined,
      );
      if (summary) {
        return {
          source,
          nativeSessionId,
          ...((bound?.native ?? legacy?.native)
            ? { native: bound?.native ?? legacy?.native }
            : {}),
          summary: projectSummary(summary),
        };
      }
      continue;
    }

    const completeSummary = deps.sessionIndexService
      ? await deps.sessionIndexService.getSessionSummaryWithCache(
          source.sessionDir,
          nativeProjectId,
          nativeSessionId,
          source.reader,
        )
      : await source.reader.getSessionSummary(nativeSessionId, nativeProjectId);
    if (completeSummary) {
      return {
        source,
        nativeSessionId,
        ...((bound?.native ?? legacy?.native)
          ? { native: bound?.native ?? legacy?.native }
          : {}),
        summary: projectSummary(toSessionListSummary(completeSummary)),
      };
    }
  }

  return null;
}

export async function findSessionSummaryAcrossProviders(
  project: Project,
  sessionId: string,
  projectId: UrlProjectId,
  deps: ProviderResolutionDeps,
  preferredProvider?: ProviderName | string,
  options?: GetSessionSummaryOptions,
  lookup?: SessionIdentityLookup,
): Promise<ResolvedSessionSummary | null> {
  const bound = boundSessionSource(project, sessionId, deps, lookup);
  if (bound === null) return null;
  // An absent stored identity retains the explicit legacy native lookup.
  const nativeSessionId =
    bound?.nativeSessionId ?? parseNativeSessionId(sessionId);
  const nativeProjectId = bound?.projectId ?? projectId;
  const projectSummary = <T extends SessionListSummary>(summary: T): T =>
    bound
      ? { ...summary, id: sessionId, provider: bound.source.provider }
      : summary;
  for (const candidate of bound
    ? [bound.source]
    : getSessionSources(project, deps, preferredProvider)) {
    const legacy = bound
      ? undefined
      : await resolveLegacySessionSource(
          candidate,
          sessionId,
          { ...project, id: nativeProjectId },
          deps,
        );
    if (legacy === null) continue;
    const source = legacy?.source ?? candidate;
    if (deps.sessionIndexService && options?.readMode === "head") {
      const cachedSummary =
        await deps.sessionIndexService.getCachedSessionSummary(
          source.sessionDir,
          nativeProjectId,
          nativeSessionId,
          source.reader,
        );
      if (cachedSummary) {
        return {
          source,
          nativeSessionId,
          ...((bound?.native ?? legacy?.native)
            ? { native: bound?.native ?? legacy?.native }
            : {}),
          summary: projectSummary(cachedSummary),
        };
      }
    }

    const summary =
      deps.sessionIndexService &&
      options?.readMode !== "head" &&
      options?.contextUsageMode !== "manual-compaction"
        ? await deps.sessionIndexService.getSessionSummaryWithCache(
            source.sessionDir,
            nativeProjectId,
            nativeSessionId,
            source.reader,
          )
        : options
          ? await source.reader.getSessionSummary(
              nativeSessionId,
              nativeProjectId,
              options,
            )
          : await source.reader.getSessionSummary(
              nativeSessionId,
              nativeProjectId,
            );
    if (summary) {
      return {
        source,
        nativeSessionId,
        ...((bound?.native ?? legacy?.native)
          ? { native: bound?.native ?? legacy?.native }
          : {}),
        summary: projectSummary(summary),
      };
    }
  }

  return null;
}
