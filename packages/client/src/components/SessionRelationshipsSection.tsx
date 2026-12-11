import type {
  SessionRelationshipEndpoint,
  SessionRelationshipPage,
} from "@yep-anywhere/shared";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useSessionRelationships } from "../hooks/useSessionRelationships";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useI18n } from "../i18n";
import {
  type ClientSummarySourceKey,
  getClientSummaryStoreForSource,
  useSessionCollectionRecord,
} from "../lib/clientSummaryStore";
import { writeClipboardText } from "../lib/clipboard";
import { loadSavedHosts } from "../lib/hostStorage";
import { recordLastActiveWorkspaceHost } from "../lib/multiHostWorkspaceUi";
import { providerChildSessionHref } from "../lib/providerChildSessions";
import {
  type RemoteSessionRelationshipEndpoint,
  type ResolvedRemoteSessionRelationship,
  resolveRemoteSessionRelationship,
} from "../lib/remoteSessionRelationship";
import { onSavedHostsWritten } from "../lib/savedHostsWritten";
import { resolveSourceKeyForSavedHost } from "../lib/sourceIdentity";
import { getProvider } from "../providers/registry";
import styles from "./SessionRelationshipsSection.module.css";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";

const LABELS: Record<string, readonly [string, string]> = {
  created_session: ["relationshipCreated", "relationshipCreatedBy"],
  provider_child: ["relationshipSubagent", "relationshipParent"],
  forked_from: ["relationshipForkedFrom", "relationshipFork"],
  cloned_from: ["relationshipClonedFrom", "relationshipClone"],
  derived_from: ["relationshipDerivedFrom", "relationshipDerived"],
  aside_of: ["relationshipAsideOf", "relationshipAside"],
  continued_from: ["relationshipContinuedFrom", "relationshipContinuation"],
  launched_harness: ["relationshipLaunched", "relationshipLaunchedBy"],
};
const TRUST = {
  "local-authenticated": "relationshipTrustLocal",
  "peer-attested": "relationshipTrustPeer",
  "provider-observed": "relationshipTrustProvider",
  "command-observed": "relationshipTrustCommand",
} as const;

function endpointHref(
  base: string,
  endpoint: SessionRelationshipEndpoint,
  type: string,
): string | undefined {
  if (endpoint.kind === "session")
    return `${base.replace(/\/$/, "")}/projects/${encodeURIComponent(endpoint.projectId)}/sessions/${encodeURIComponent(endpoint.sessionId)}`;
  if (endpoint.kind === "provider-child" && type === "provider_child")
    return providerChildSessionHref(
      base,
      endpoint.projectId,
      endpoint.parentSessionId,
      endpoint.childId,
    );
  // An unfamiliar predicate cannot acquire native-child navigation semantics.
  return undefined;
}

function sameResolvedRemote(
  a: ResolvedRemoteSessionRelationship | null,
  b: ResolvedRemoteSessionRelationship | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.hostLabel === b.hostLabel &&
    a.title === b.title &&
    a.href === b.href &&
    a.hostId === b.hostId &&
    a.sessionId === b.sessionId &&
    a.serverId === b.serverId
  );
}

function useRemoteSessionRelationship(
  endpoint: RemoteSessionRelationshipEndpoint | null,
  currentBasePath: string,
  currentSourceKey: ClientSummarySourceKey,
): ResolvedRemoteSessionRelationship | null {
  const cached = useRef<ResolvedRemoteSessionRelationship | null>(null);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!endpoint) return () => {};
      const unsubscribers: (() => void)[] = [];
      const attachStores = () => {
        for (const host of loadSavedHosts().hosts) {
          if (host.mode !== "relay" || !host.relayUsername) continue;
          const key = resolveSourceKeyForSavedHost(host);
          if (key === currentSourceKey) continue;
          unsubscribers.push(
            getClientSummaryStoreForSource(key).subscribe(onStoreChange),
          );
        }
      };
      attachStores();
      const unsubHosts = onSavedHostsWritten(() => {
        for (const fn of unsubscribers.splice(0)) fn();
        attachStores();
        onStoreChange();
      });
      return () => {
        unsubHosts();
        for (const fn of unsubscribers.splice(0)) fn();
      };
    },
    [endpoint, currentSourceKey],
  );
  const getSnapshot =
    useCallback((): ResolvedRemoteSessionRelationship | null => {
      if (!endpoint) return null;
      const next = resolveRemoteSessionRelationship({
        endpoint,
        currentBasePath,
        currentSourceKey,
      });
      if (sameResolvedRemote(cached.current, next)) return cached.current;
      cached.current = next;
      return next;
    }, [endpoint, currentBasePath, currentSourceKey]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function RelationshipRow({
  row,
  sessionId,
  onNavigate,
}: {
  row: SessionRelationshipPage["relationships"][number];
  sessionId: string;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const base = useRemoteBasePath();
  const { sourceKey } = useCurrentSourceRuntime();
  const [copyResult, setCopyResult] = useState<{
    sessionId: string;
    success: boolean;
  } | null>(null);
  const outgoing =
    row.source.kind === "session" && row.source.sessionId === sessionId;
  const other = outgoing ? row.target : row.source;
  const summary = useSessionCollectionRecord(
    other.kind === "session" ? other.sessionId : null,
  );
  const remote = useRemoteSessionRelationship(
    other.kind === "remote-session" ? other : null,
    base,
    sourceKey,
  );
  const proof = row.evidence.reduce<(typeof row.evidence)[number] | undefined>(
    (latest, entry) =>
      !latest || entry.observedAt > latest.observedAt ? entry : latest,
    undefined,
  );
  const id =
    other.kind === "session" || other.kind === "remote-session"
      ? other.sessionId
      : other.kind === "provider-child"
        ? other.childId
        : undefined;
  const title =
    summary?.customTitle ||
    summary?.title ||
    remote?.title ||
    (outgoing ? proof?.title || proof?.agentType : undefined) ||
    id ||
    t("sessionRelationshipsUnknownTarget");
  const label = LABELS[row.type]?.[outgoing ? 0 : 1];
  const href =
    other.kind === "remote-session"
      ? remote?.href
      : endpointHref(base, other, row.type);
  const trustLabel =
    proof && Object.hasOwn(TRUST, proof.trust) ? TRUST[proof.trust] : undefined;
  const sourceDescriptor =
    other.kind === "remote-session"
      ? remote?.hostLabel
      : typeof other.provider === "string"
        ? getProvider(other.provider).displayName
        : null;
  const copied =
    other.kind === "remote-session" && copyResult?.sessionId === other.sessionId
      ? copyResult
      : null;
  return (
    <li className={styles.row}>
      <span className={styles.predicate}>
        {label ? t(label as never) : row.type}
      </span>
      {href ? (
        <Link
          className={styles.link}
          to={href}
          state={remote?.linkState}
          onClick={(event) => {
            if (
              !event.defaultPrevented &&
              event.button === 0 &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey
            ) {
              if (remote?.hostId) {
                recordLastActiveWorkspaceHost(remote.hostId);
              }
              onNavigate?.();
            }
          }}
        >
          {title}
        </Link>
      ) : other.kind === "remote-session" ? (
        <div className={styles.remoteTarget}>
          <span className={`${styles.target} ${styles.mono}`}>{title}</span>
          <Button
            variant="ghost"
            size="small"
            className={styles.copy}
            onClick={async () => {
              const success = await writeClipboardText(other.sessionId);
              setCopyResult({ sessionId: other.sessionId, success });
            }}
          >
            {copied
              ? t(
                  copied.success
                    ? "sessionRelationshipsCopiedId"
                    : "sessionRelationshipsCopyIdFailed",
                )
              : t("sessionRelationshipsCopyId")}
          </Button>
        </div>
      ) : (
        <span className={styles.target}>{title}</span>
      )}
      <span className={styles.proof}>
        {sourceDescriptor}
        {proof && (
          <>
            {sourceDescriptor ? " " : null}
            {trustLabel && <>· {t(trustLabel)} </>}·{" "}
            <time dateTime={proof.observedAt}>
              {new Date(proof.observedAt).toLocaleString()}
            </time>
          </>
        )}
      </span>
    </li>
  );
}

/** Mounted by Session Info only after its source capability/authority resolves. */
function SessionRelationshipsPage({
  projectId,
  sessionId,
  onNavigate,
}: {
  projectId: string;
  sessionId: string;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const { page, loading, error, refetch } = useSessionRelationships(
    projectId,
    sessionId,
    cursor,
  );
  const refresh = () => {
    if (cursor) setCursors([]);
    else void refetch();
  };
  return (
    <section
      className={styles.root}
      aria-label={t("sessionRelationshipsTitle")}
    >
      <div className={styles.heading}>
        <h3 className={styles.title}>{t("sessionRelationshipsTitle")}</h3>
        <Button
          variant="ghost"
          size="small"
          onClick={refresh}
          disabled={loading}
        >
          {t("sessionRelationshipsRefresh")}
        </Button>
      </div>
      <p className={styles.note}>{t("sessionRelationshipsCoverage")}</p>
      {loading && !page && (
        <p className={styles.note} role="status">
          {t("sessionRelationshipsLoading")}
        </p>
      )}
      {error && (
        <Banner tone="error" role="status" compact>
          {t("sessionRelationshipsUnavailable")}
        </Banner>
      )}
      {page && (
        <>
          {page.relationships.length ? (
            <ul className={styles.list}>
              {page.relationships.map((row, index) => (
                <RelationshipRow
                  key={JSON.stringify([
                    row.type,
                    row.source,
                    row.target,
                    index,
                  ])}
                  row={row}
                  sessionId={sessionId}
                  onNavigate={onNavigate}
                />
              ))}
            </ul>
          ) : (
            <p className={styles.note}>{t("sessionRelationshipsEmpty")}</p>
          )}
          {(cursor || page.nextCursor) && (
            <nav
              className={styles.paging}
              aria-label={t("sessionRelationshipsPages")}
            >
              <Button
                disabled={loading || !cursor}
                onClick={() => setCursors((previous) => previous.slice(0, -1))}
              >
                {t("sessionRelationshipsPrevious")}
              </Button>
              <span className={styles.note}>
                {t("sessionRelationshipsPage", { page: cursors.length + 1 })}
              </span>
              <Button
                disabled={loading || !page.nextCursor}
                onClick={() => {
                  if (page.nextCursor)
                    setCursors((previous) => [...previous, page.nextCursor!]);
                }}
              >
                {t("sessionRelationshipsNext")}
              </Button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}

export function SessionRelationshipsSection(props: {
  projectId: string;
  sessionId: string;
  onNavigate?: () => void;
}) {
  const { sourceKey } = useCurrentSourceRuntime();
  return (
    <SessionRelationshipsPage
      key={JSON.stringify([sourceKey, props.projectId, props.sessionId])}
      {...props}
    />
  );
}
