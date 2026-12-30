import { sessionBusyness } from "./session-busyness.js";
import { inspectApiSession } from "./session-inspection.js";
import { createSessionStateSubscriber } from "./session-follow.js";
import { getLogger } from "../logging/logger.js";
import type { EventBus } from "../watcher/EventBus.js";
import { describeBackingStore } from "./backing-store.js";
import { selectionSchema, type SelectionQuery } from "./selection-contracts.js";
import { readProviderUsage } from "./provider-usage.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import { CoreApiError } from "./errors.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { isDetachedProjectPath } from "../projects/paths.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { projectCatalogIdentityResult } from "../sessions/catalog-identity.js";
import {
  sessionCatalogRowKey,
  type SessionCatalogRow,
} from "../sessions/catalog-types.js";
import type { RetainedSessionQuery } from "../services/retained-session-query.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import { getAllProviders } from "../sdk/providers/index.js";
import type { ApiSession } from "./contracts.js";
import type { CoreApiSources } from "./service.js";
import { apiSessionState } from "./owned-sessions.js";
import { compactionContinuesWithInstructions } from "../routes/session-input-admission.js";
import {
  type AgentAuthRouterOverview,
  isClaudeProviderName,
  isYaSessionId,
} from "@yep-anywhere/shared";
import {
  filedProjectId,
  folderProjectId,
  sessionWorktreePath,
} from "../metadata/session-working-project.js";

/** The injected provider, or every registered one, narrowed to those enabled. */
export function configuredApiProviders(options: {
  provider?: AgentProvider | null;
  enabledProviders?: string[];
}) {
  const providers =
    options.provider === null
      ? []
      : options.provider
        ? [options.provider]
        : getAllProviders();
  return options.enabledProviders?.length
    ? providers.filter((p) => options.enabledProviders!.includes(p.name))
    : providers;
}

export function productionApiSources(deps: {
  scanner: Pick<ProjectScanner, "readRetainedProjects"> &
    Partial<Pick<ProjectScanner, "isUnaddedTemporaryProjectPath">>;
  sessions: Pick<RetainedSessionCollections, "read"> &
    Partial<Pick<RetainedSessionCollections, "readNativeRows">>;
  collection?: () => Pick<RetainedSessionQuery, "apiPage" | "apiStatus">;
  /**
   * With its identity store, native catalog rows are projected to public ids.
   * Without one a row keeps its native id, which is the public id only for a
   * session YA did not create.
   */
  metadata?: Pick<SessionMetadataService, "getMetadata"> &
    Partial<
      Pick<
        SessionMetadataService,
        "identities" | "getMetadataBatch" | "updateMetadata" | "worktreeLinks"
      >
    >;
  providers: () => readonly (Pick<
    AgentProvider,
    "name" | "displayName" | "supportsSteering" | "supportsPermissionMode"
  > &
    Partial<
      Pick<
        AgentProvider,
        "getAvailableModels" | "getModelCatalogStatus" | "getSubscriptionUsage"
      >
    >)[];
  supervisor?: Pick<Supervisor, "getProcessForSession">;
  eventBus?: Pick<EventBus, "subscribe"> & Partial<Pick<EventBus, "emit">>;
  agentAuthRouter?: Pick<AgentAuthRouter, "selection"> &
    Partial<Pick<AgentAuthRouter, "selectionAll">>;
  sessionState?: (sessionId: string) => string;
  ownedSessions?: () => readonly import("./contracts.js").ApiSession[];
  hiddenProjects: NonNullable<CoreApiSources["hiddenProjects"]>;
}): CoreApiSources {
  const summary = (
    row: Readonly<SessionCatalogRow> & { worktreePath?: string },
  ): ApiSession => {
    const metadata = deps.metadata?.getMetadata(row.sessionId);
    const process = deps.supervisor?.getProcessForSession(row.sessionId);
    return {
      id: row.sessionId,
      projectId: filedProjectId(deps.metadata, metadata, row.projectId),
      worktreePath: sessionWorktreePath(
        deps.metadata,
        metadata,
        folderProjectId(row),
      ),
      provider: metadata?.provider ?? row.provider ?? row.catalogFamily,
      title: metadata?.customTitle ?? row.title ?? null,
      // An Antigravity row has a title only once `agy` has generated one.
      hasCustomTitle: Boolean(
        metadata?.customTitle ||
          (row.catalogFamily === "antigravity" && row.title?.trim()),
      ),
      updatedAt: row.updatedAt,
      createdByUser: metadata?.createdByUser,
      apiClient: metadata?.apiClient,
      labels: metadata?.labels?.length ? metadata.labels : undefined,
      inboxVisibility:
        metadata?.inboxVisibility === "default"
          ? undefined
          : metadata?.inboxVisibility,
      state:
        deps.sessionState?.(row.sessionId) ??
        (process ? apiSessionState(process) : "not-running"),
      ...(process && !process.isTerminated ? sessionBusyness(process) : {}),
    };
  };
  const identityMetadata = deps.metadata?.identities
    ? (deps.metadata as SessionMetadataService)
    : undefined;
  const collection = deps.collection;
  const updateMetadata = deps.metadata?.updateMetadata?.bind(deps.metadata);
  return {
    ...(updateMetadata && {
      updateSessionMetadata: async (sessionId, patch) => {
        await updateMetadata(sessionId, patch);
        try {
          deps.eventBus?.emit?.({
            type: "session-metadata-changed",
            sessionId,
            ...patch,
            timestamp: new Date().toISOString(),
          });
        } catch (error) {
          getLogger().warn(
            { error, sessionId },
            "Session metadata notification failed",
          );
        }
      },
    }),
    ...(collection &&
      ({
        sessionCatalog: async (signal) => {
          signal?.throwIfAborted();
          const { complete, refreshing } = await collection().apiStatus();
          signal?.throwIfAborted();
          return { complete, refreshing };
        },
        sessionPage: async (query, signal) => {
          const { rows, native, catalog, hasMore } = await collection().apiPage(
            query,
            () => deps.ownedSessions?.() ?? [],
            signal,
          );
          const projected = await projectCatalogIdentityResult(
            native.filter((row): row is Readonly<SessionCatalogRow> => !!row),
            identityMetadata,
            signal,
          );
          signal?.throwIfAborted();
          const byKey = new Map(
            projected.rows.map((row) => [
              sessionCatalogRowKey({ ...row, sessionId: row.nativeSessionId }),
              row,
            ]),
          );
          const items: ApiSession[] = [];
          for (const entry of rows) {
            if (entry.owned) {
              items.push(entry.owned);
            } else if (entry.native_key) {
              const row = byKey.get(entry.native_key);
              if (
                row?.sessionId !== entry.id ||
                isDetachedProjectPath(row.projectPath)
              )
                continue;
              const item = summary(row);
              if (item.projectId === entry.project_id) items.push(item);
            }
          }
          return {
            items,
            hasMore,
            catalog: {
              complete: catalog.complete && projected.conflicts.length === 0,
              refreshing: catalog.refreshing,
            },
          };
        },
      } satisfies Pick<CoreApiSources, "sessionCatalog" | "sessionPage">)),
    async session(id, signal) {
      const readNativeRows = deps.sessions.readNativeRows;
      if (!readNativeRows) return undefined;
      signal?.throwIfAborted();
      const identities = deps.metadata?.identities;
      // A row is published under this id either by its own native spelling or
      // through the one native binding the identity store allows a YA id.
      const bound =
        identities && isYaSessionId(id)
          ? identities.resolveYa(id)?.native
          : undefined;
      const projection = await projectCatalogIdentityResult(
        await readNativeRows.call(deps.sessions, [
          id,
          ...(bound ? [String(bound.id)] : []),
        ]),
        identities ? (deps.metadata as SessionMetadataService) : undefined,
        signal,
      );
      signal?.throwIfAborted();
      // The catalog status separately decides whether absence is established.
      const rows = projection.rows.filter((row) => row.sessionId === id);
      if (new Set(rows.map(folderProjectId)).size > 1) return undefined;
      let session = rows
        .filter((row) => !isDetachedProjectPath(row.projectPath))
        .map(summary)
        .at(-1);
      for (const owned of deps.ownedSessions?.() ?? []) {
        if (owned.id !== id) continue;
        if (session && session.projectId !== owned.projectId) return undefined;
        session ??= owned;
      }
      if (!session) return undefined;
      const candidate = rows.length === 1 ? rows[0] : undefined;
      const row =
        candidate &&
        filedProjectId(
          deps.metadata,
          deps.metadata?.getMetadata(id),
          candidate.projectId,
        ) === session.projectId
          ? candidate
          : undefined;
      return {
        session,
        backingStore: describeBackingStore(session.provider, row),
        asyncQuestions: row?.asyncQuestions,
      };
    },
    async backingStore(session, signal) {
      signal?.throwIfAborted();
      const result = await deps.sessions.read();
      const projection = await projectCatalogIdentityResult(
        result.rows,
        deps.metadata?.identities
          ? (deps.metadata as SessionMetadataService)
          : undefined,
        signal,
      );
      signal?.throwIfAborted();
      const candidates = projection.rows.filter(
        (row) => row.sessionId === session.id,
      );
      const candidate = candidates.length === 1 ? candidates[0] : undefined;
      const row =
        candidate &&
        filedProjectId(
          deps.metadata,
          deps.metadata?.getMetadata(session.id),
          candidate.projectId,
        ) === session.projectId
          ? candidate
          : undefined;
      return describeBackingStore(session.provider, row);
    },
    sessionInspection: (id) =>
      inspectApiSession(id, deps.metadata, deps.supervisor),
    providerUsage: (provider) => readProviderUsage(deps.providers(), provider),
    async selection(query, signal) {
      signal?.throwIfAborted();
      const provider = deps
        .providers()
        .find((item) => item.name === query.provider);
      if (!provider)
        throw new CoreApiError(
          "invalid_request",
          "Provider is not configured on this server",
          400,
        );
      const observedAt = new Date().toISOString();
      if (query.routing === "direct") {
        const models = await provider.getAvailableModels?.();
        signal?.throwIfAborted();
        const catalog = provider.getModelCatalogStatus?.();
        return selectionSchema.parse({
          provider: query.provider,
          routing: "direct",
          available:
            !!models &&
            (query.provider !== "antigravity" || catalog?.source === "live"),
          observedAt,
          models,
          catalog,
        });
      }
      const router = deps.agentAuthRouter;
      if (router && !router.selectionAll) {
        const overview = await router.selection(query.provider, query.routerId);
        signal?.throwIfAborted();
        return selectionSchema.parse({
          provider: query.provider,
          routing: "aar",
          available: !!overview,
          observedAt: overview?.observedAt ?? observedAt,
          ...(overview && {
            ...routerSelectionFeatures(overview),
            ...routerSelectionChoices(overview, query.provider),
          }),
        });
      }

      const discovery = await router?.selectionAll?.(query.provider);
      signal?.throwIfAborted();
      const entries = (discovery?.routers ?? []).filter(
        (entry) =>
          query.routerId === undefined || query.routerId === entry.routerId,
      );
      const reachable = entries.flatMap(({ overview, ...entry }) =>
        overview ? [{ ...entry, overview }] : [],
      );
      const preferred = (
        reachable.find((entry) => entry.isDefault) ?? reachable[0]
      )?.overview;
      const choices = reachable.map(({ routerId, label, overview }) => {
        const { pools, accounts } = routerSelectionChoices(
          overview,
          query.provider,
        );
        return {
          pools: pools.map((pool) => ({
            ...pool,
            routerId,
            routerLabel: label,
          })),
          accounts: accounts.map((account) => ({ ...account, routerId })),
        };
      });
      return selectionSchema.parse({
        provider: query.provider,
        routing: "aar",
        defaultRouterId: discovery?.defaultRouterId ?? null,
        available: reachable.length > 0,
        observedAt: preferred?.observedAt ?? observedAt,
        ...(preferred && routerSelectionFeatures(preferred)),
        routers: entries.map(
          ({ routerId, label, kind, host, isDefault, overview, error }) => ({
            routerId,
            label,
            kind,
            host,
            isDefault,
            error,
            available: overview !== null,
            ...(overview && {
              observedAt: overview.observedAt,
              ...routerSelectionFeatures(overview),
            }),
          }),
        ),
        pools: choices.flatMap(({ pools }) => pools),
        accounts: choices.flatMap(({ accounts }) => accounts),
      });
    },
    async projects(signal) {
      signal?.throwIfAborted();
      const result = await deps.scanner.readRetainedProjects();
      signal?.throwIfAborted();
      return {
        items: result.projects
          .filter(
            (p) =>
              !isDetachedProjectPath(p.path) &&
              !deps.scanner.isUnaddedTemporaryProjectPath?.(p.path),
          )
          .map((p) => ({ id: p.id, name: p.name, path: p.path })),
        catalog: { complete: result.complete, refreshing: result.refreshing },
      };
    },
    async sessions(signal) {
      signal?.throwIfAborted();
      const result = await deps.sessions.read();
      signal?.throwIfAborted();
      // Catalog rows are keyed by native id. A session keeps the YA id its
      // creator was given once its process ends only through this projection.
      const projection = deps.metadata?.identities
        ? await projectCatalogIdentityResult(
            result.rows,
            deps.metadata as SessionMetadataService,
            signal,
          )
        : { rows: result.rows, conflicts: [] };
      const rows: ReadonlyArray<
        Readonly<SessionCatalogRow> & { worktreePath?: string }
      > = projection.rows;
      signal?.throwIfAborted();
      // Session-wide metadata cannot disambiguate conflicting native sources.
      const sourceProjects = new Map<string, string>();
      const ambiguous = new Set<string>();
      for (const row of rows) {
        const projectId = folderProjectId(row);
        const previous = sourceProjects.get(row.sessionId);
        if (previous !== undefined && previous !== projectId)
          ambiguous.add(row.sessionId);
        sourceProjects.set(row.sessionId, projectId);
      }
      const items = rows
        .filter((row) => !ambiguous.has(row.sessionId))
        .filter((r) => !isDetachedProjectPath(r.projectPath))
        .map(summary);
      const byId = new Map<string, ApiSession>(
        items.map((item) => [item.id, item]),
      );
      for (const owned of deps.ownedSessions?.() ?? []) {
        if (ambiguous.has(owned.id)) continue;
        const existing = byId.get(owned.id);
        if (existing && existing.projectId !== owned.projectId) {
          ambiguous.add(owned.id);
          byId.delete(owned.id);
          continue;
        }
        if (!existing) byId.set(owned.id, owned);
      }
      return {
        items: [...byId.values()].filter((item) => !ambiguous.has(item.id)),
        catalog: {
          complete:
            result.catalog.complete && projection.conflicts.length === 0,
          refreshing: result.catalog.refreshing,
        },
      };
    },
    async providers(signal) {
      signal?.throwIfAborted();
      return deps.providers().map((p) => ({
        id: p.name,
        name: p.displayName,
        supportsSteering: p.supportsSteering,
        supportsPermissionMode: p.supportsPermissionMode,
        compaction: {
          supported:
            p.name === "codex" ||
            p.name === "pi" ||
            (p.name === "antigravity" && p.supportsSteering) ||
            isClaudeProviderName(p.name),
          honorsInstructions:
            p.name === "antigravity" ||
            p.name === "pi" ||
            isClaudeProviderName(p.name),
          continuesWithInstructions: compactionContinuesWithInstructions(
            p.name,
          ),
        },
      }));
    },
    subscribeSession: createSessionStateSubscriber({
      supervisor: deps.supervisor,
      eventBus: deps.eventBus,
    }),
    hiddenProjects: deps.hiddenProjects,
  };
}

/**
 * A router account's credit read, rebuilt field by field: the paired router is
 * outside this server, so a malformed row is dropped instead of failing the
 * whole selection response.
 */
function routerSelectionFeatures(overview: AgentAuthRouterOverview) {
  return {
    serviceTierSelection: overview.serviceTierSelection,
    creditsSelection: overview.creditsSelection,
    sessionSizeSelection: overview.sessionSizeSelection,
    policies:
      overview.policies ??
      overview.supportedPolicies?.map((id) => ({ id, label: id })),
  };
}

function routerSelectionChoices(
  overview: AgentAuthRouterOverview,
  provider: SelectionQuery["provider"],
) {
  return {
    pools: overview.pools.filter((pool) => pool.provider === provider),
    accounts: overview.accounts
      .filter((account) => account.provider === provider)
      .map(({ quota, windows, creditUse, ...rest }) => {
        // Credit fields come only from the sanitized quota read.
        const { credits: _raw, ...account } = rest as typeof rest & {
          credits?: unknown;
        };
        const credits = routerCredits(quota);
        const limits = routerQuota(quota, windows);
        return {
          ...account,
          ...(creditUse === "on-request" || creditUse === "blocked"
            ? { creditUse }
            : {}),
          ...(credits ? { credits } : {}),
          ...(limits ? { quota: limits } : {}),
        };
      }),
  };
}

/** Limits from the router's own last read, under the same row-by-row rule. */
function routerQuota(
  quota: AgentAuthRouterOverview["accounts"][number]["quota"],
  windows: AgentAuthRouterOverview["accounts"][number]["windows"] | undefined,
) {
  if (typeof quota?.observedAt !== "string" || !Array.isArray(windows))
    return undefined;
  const rows = windows.flatMap((window) =>
    typeof window?.bucket === "string" &&
    /^[\w.:-]{1,100}$/.test(window.bucket) &&
    typeof window.usedPercent === "number"
      ? [
          {
            bucket: window.bucket,
            usedPercent: window.usedPercent,
            remainingPercent:
              typeof window.remainingPercent === "number"
                ? window.remainingPercent
                : Math.max(0, 100 - window.usedPercent),
            ...(typeof window.windowMinutes === "number"
              ? { windowMinutes: window.windowMinutes }
              : {}),
            ...(typeof window.resetsAt === "string" &&
            Number.isFinite(Date.parse(window.resetsAt))
              ? { resetsAt: window.resetsAt }
              : {}),
          },
        ]
      : [],
  );
  return rows.length > 0
    ? { observedAt: quota.observedAt, windows: rows }
    : undefined;
}

function routerCredits(
  quota: AgentAuthRouterOverview["accounts"][number]["quota"],
) {
  const credits = quota?.credits as Record<string, unknown> | undefined;
  if (
    !quota ||
    !credits ||
    typeof credits.hasCredits !== "boolean" ||
    typeof credits.unlimited !== "boolean" ||
    typeof credits.spendControlReached !== "boolean"
  )
    return undefined;
  const observedAt = quota.ordinaryUsageObservedAt ?? quota.observedAt;
  return {
    hasCredits: credits.hasCredits,
    unlimited: credits.unlimited,
    spendControlReached: credits.spendControlReached,
    balance:
      typeof credits.balance === "string" &&
      /^-?\d{1,15}(\.\d{1,12})?$/.test(credits.balance)
        ? credits.balance
        : null,
    ...(typeof quota.ordinaryUsageAllowed === "boolean"
      ? { includedUsageAllowed: quota.ordinaryUsageAllowed }
      : {}),
    observedAt: typeof observedAt === "string" ? observedAt : "",
  };
}
