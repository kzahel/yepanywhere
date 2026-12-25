import {
  DEFAULT_RELAY_URL,
  normalizeRelayUrl,
  PUBLIC_SHARE_ROOT_MEMBER_KEY,
  type PublicSessionShareMode,
  sanitizeSessionTitle,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Link,
  type To,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { BrandWordmark } from "../components/BrandWordmark";
import { ConversationViewIcon } from "../components/ConversationViewIcon";
import { PublicShareMemberBar } from "../components/PublicShareMemberBar";
import { PublicShareTranscriptPane } from "../components/PublicShareTranscriptPane";
import { TranscriptSearchIcon } from "../components/TranscriptSearchIcon";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { IconButton } from "../components/ui/Button";
import { Spinner } from "../components/ui/Spinner";
import { ViewerCountIndicator } from "../components/ViewerCountIndicator";
import type { PublicShareContextValue } from "../contexts/PublicShareContext";
import { SchemaValidationProvider } from "../contexts/SchemaValidationContext";
import { StreamingMarkdownProvider } from "../contexts/StreamingMarkdownContext";
import { ToastProvider } from "../contexts/ToastContext";
import { usePublicShareTranscripts } from "../hooks/usePublicShareTranscripts";
import { useI18n } from "../i18n";
import { setShareMemberParam } from "../lib/publicShareDelegation";
import { requestSessionIsearchOpen } from "../lib/sessionIsearchGuide";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import styles from "./PublicSharePage.module.css";

const PUBLIC_SHARE_VIEWER_ID_KEY = "yep-anywhere-public-share-viewer-id";
const PUBLIC_SHARE_VIEWER_ID_REGEX = /^[A-Za-z0-9_-]{8,128}$/;

interface PublicShareHints {
  capturedAt: string | null;
  initialPrompt: string | null;
  mode: PublicSessionShareMode | null;
  projectName: string | null;
  title: string | null;
  version: number | null;
}

function generateViewerId(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  if (globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 18)}`;
}

function getPublicShareViewerId(): string {
  try {
    const existing = sessionStorage.getItem(PUBLIC_SHARE_VIEWER_ID_KEY);
    if (existing && PUBLIC_SHARE_VIEWER_ID_REGEX.test(existing)) {
      return existing;
    }
    const next = generateViewerId();
    sessionStorage.setItem(PUBLIC_SHARE_VIEWER_ID_KEY, next);
    return next;
  } catch {
    return generateViewerId();
  }
}

function parseShareHints(hash: string): PublicShareHints {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const mode = params.get("m");
  return {
    capturedAt: params.get("c"),
    initialPrompt: params.get("q"),
    mode: mode === "frozen" || mode === "live" ? mode : null,
    projectName: params.get("p"),
    title: params.get("t"),
    version: params.get("v") === "2" ? 2 : null,
  };
}

function formatSnapshotDate(timestamp: string | null): string | null {
  if (!timestamp) {
    return null;
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const now = new Date();
  const includeYear = date.getFullYear() !== now.getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" } : {}),
  });
}

export function PublicSharePage() {
  const { secret } = useParams<{ secret: string }>();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const requestedViewerId = searchParams.get("viewerId");
  const shareIdentity = JSON.stringify([
    secret ?? "",
    searchParams.get("h") ?? "",
    searchParams.get("r") ?? "",
    requestedViewerId && PUBLIC_SHARE_VIEWER_ID_REGEX.test(requestedViewerId)
      ? requestedViewerId
      : "",
    location.hash,
  ]);
  return (
    <PublicSharePageGeneration
      key={shareIdentity}
      locationHash={location.hash}
    />
  );
}

/** Links that open an included session at this share's own address. */
function useMemberLink(memberKeys: ReadonlySet<string>) {
  const { pathname, search, hash } = useLocation();
  return useCallback(
    (key: string): To | null => {
      if (key !== PUBLIC_SHARE_ROOT_MEMBER_KEY && !memberKeys.has(key))
        return null;
      const params = new URLSearchParams(search);
      params.delete("member");
      setShareMemberParam(params, key);
      return { pathname, search: params.toString(), hash };
    },
    [hash, memberKeys, pathname, search],
  );
}

function PublicSharePageGeneration({ locationHash }: { locationHash: string }) {
  const { t } = useI18n();
  const { secret } = useParams<{ secret: string }>();
  const [searchParams] = useSearchParams();
  const [viewerId] = useState(() => {
    const requestedViewerId = searchParams.get("viewerId");
    return requestedViewerId &&
      PUBLIC_SHARE_VIEWER_ID_REGEX.test(requestedViewerId)
      ? requestedViewerId
      : getPublicShareViewerId();
  });
  const [conversationViewEnabled, setConversationViewEnabled] = useState(true);
  const [floatingControlsElement, setFloatingControlsElement] =
    useState<HTMLDivElement | null>(null);
  const [scrollSnapshots] = useState(
    () => new Map<string, SessionRouteScrollSnapshot>(),
  );

  const memberKey = searchParams.get("member") || PUBLIC_SHARE_ROOT_MEMBER_KEY;
  const relayUsername = searchParams.get("h") ?? "";
  const relayConfig = useMemo((): { error: string | null; url: string } => {
    try {
      return {
        error: null,
        url: normalizeRelayUrl(searchParams.get("r") ?? DEFAULT_RELAY_URL),
      };
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
        url: DEFAULT_RELAY_URL,
      };
    }
  }, [searchParams]);
  const hints = useMemo(() => parseShareHints(locationHash), [locationHash]);
  const { states, members, loadOlder, readOlderSearchPage } =
    usePublicShareTranscripts(
      {
        secret,
        relayUsername,
        relayUrl: relayConfig.url,
        relayError: relayConfig.error,
        viewerId,
        chunked: hints.version === 2,
      },
      memberKey,
    );
  const shareGrant = useMemo<PublicShareContextValue | null>(
    () =>
      secret && relayUsername
        ? {
            projectId: null,
            relayUrl: relayConfig.url,
            relayUsername,
            secret,
            viewerId,
          }
        : null,
    [relayConfig.url, relayUsername, secret, viewerId],
  );
  const memberKeys = useMemo(
    () => new Set(members?.map(({ key }) => key)),
    [members],
  );
  const memberLink = useMemberLink(memberKeys);
  const hasDelegation = members !== null && members.length > 1;

  const current = states[memberKey];
  const response = current?.transcript?.response;
  const metadata = current?.metadata;
  const share = response?.share;
  const atRoot = memberKey === PUBLIC_SHARE_ROOT_MEMBER_KEY;
  const member = members?.find(({ key }) => key === memberKey);
  // What the link itself says describes the root alone.
  const linkHints = atRoot ? hints : null;
  const title =
    share?.title ??
    response?.session.customTitle ??
    response?.session.title ??
    member?.title ??
    metadata?.title ??
    linkHints?.title ??
    null;
  const projectName =
    share?.source.projectName ??
    metadata?.projectName ??
    member?.projectName ??
    linkHints?.projectName;
  const mode = share?.mode ?? metadata?.mode ?? hints.mode;
  const capturedAt =
    share?.capturedAt ?? metadata?.capturedAt ?? linkHints?.capturedAt ?? null;
  const activeViewerCount = share?.activeViewerCount ?? null;
  const retrying = current?.retrying ?? false;
  const error = current?.error ?? null;
  // The transcript on screen is older than the connection's last good reply.
  const stale = response !== undefined && (retrying || error !== null);
  const badge = useMemo((): {
    label: string;
    tone: "accent" | "neutral" | "warning";
  } | null => {
    if (mode === "live") {
      if (!stale) return { label: t("publicShareLiveBadge"), tone: "accent" };
      return {
        label: t(
          retrying
            ? "publicShareReconnectingBadge"
            : "publicShareDisconnectedBadge",
        ),
        tone: "warning",
      };
    }
    if (mode === "frozen") {
      const snapshotDate = formatSnapshotDate(capturedAt);
      return {
        label: snapshotDate
          ? `${t("publicShareFrozenBadge")} ${snapshotDate}`
          : t("publicShareFrozenBadge"),
        tone: "neutral",
      };
    }
    return null;
  }, [capturedAt, mode, retrying, stale, t]);
  const loadStatusLabel = retrying
    ? t("publicShareRetrying")
    : t("publicShareLoading");
  const initialPromptPreview =
    metadata?.initialPrompt ?? linkHints?.initialPrompt;

  useEffect(() => {
    const safeTitle = title ? sanitizeSessionTitle(title) : "";
    document.title = safeTitle ? `${safeTitle} - Public Share` : "Public Share";
  }, [title]);

  const placeholder = error ? (
    <Banner tone="error" className={styles.errorInline}>
      {error}
      {!atRoot && (
        <>
          {" "}
          <Link to={memberLink(PUBLIC_SHARE_ROOT_MEMBER_KEY) ?? "."}>
            {t("publicShareMemberOpenRoot")}
          </Link>
        </>
      )}
    </Banner>
  ) : initialPromptPreview ? (
    <div className={styles.preview}>
      <div className={styles.previewText}>{initialPromptPreview}</div>
      <div className={styles.fetchStatus} role="status">
        <Spinner size="small" />
        {loadStatusLabel}
      </div>
    </div>
  ) : (
    <div className={styles.empty}>
      <Spinner size="small" />
      {loadStatusLabel}
    </div>
  );
  const openKeys = states[memberKey]
    ? Object.keys(states)
    : [...Object.keys(states), memberKey];

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <div className={styles.headerLeft}>
            <BrandWordmark variant="full" className={styles.brandWordmark} />
            {projectName && (
              <span className={styles.project} title={projectName}>
                {projectName}
              </span>
            )}
            <div className={styles.titleRow}>
              <h1 className={styles.title}>
                {title ?? t("publicShareUntitled")}
              </h1>
            </div>
          </div>
          <div className={styles.headerActions}>
            {mode === "live" && activeViewerCount !== null && (
              <ViewerCountIndicator
                count={activeViewerCount}
                label={t("publicShareActiveViewers", {
                  count: activeViewerCount,
                })}
              />
            )}
            {badge && (
              <Badge role="status" tone={badge.tone}>
                {badge.label}
              </Badge>
            )}
          </div>
        </div>
      </header>
      {hasDelegation && (
        <PublicShareMemberBar
          members={members}
          currentKey={memberKey}
          memberLink={memberLink}
          stale={stale}
        />
      )}
      {stale && error && (
        <Banner tone="warning" role="status" className={styles.stopped}>
          {t("publicShareUpdatesStopped", { reason: error })}
        </Banner>
      )}
      <ToastProvider>
        <SchemaValidationProvider>
          <StreamingMarkdownProvider>
            <div className={styles.panes}>
              {openKeys.map((key) => (
                <PublicShareTranscriptPane
                  key={key}
                  memberKey={key}
                  state={states[key]}
                  active={key === memberKey}
                  shareGrant={shareGrant}
                  members={hasDelegation ? members : null}
                  memberLink={memberLink}
                  mode={mode}
                  linkedFileMode={
                    states[key]?.transcript?.response.share.linkedFileMode ??
                    states[key]?.metadata?.linkedFileMode ??
                    members?.find((other) => other.key === key)?.linkedFileMode
                  }
                  conversationViewEnabled={conversationViewEnabled}
                  followButtonTarget={
                    key === memberKey ? floatingControlsElement : null
                  }
                  scrollSnapshots={scrollSnapshots}
                  onLoadOlder={loadOlder}
                  onReadOlderSearchPage={readOlderSearchPage}
                  placeholder={key === memberKey ? placeholder : null}
                />
              ))}
            </div>
          </StreamingMarkdownProvider>
        </SchemaValidationProvider>
      </ToastProvider>
      {response && (
        <div
          className={styles.floatingControls}
          ref={setFloatingControlsElement}
        >
          <IconButton
            elevated
            className={styles.conversationToggle}
            onClick={requestSessionIsearchOpen}
            label={t("toolbarTranscriptSearch")}
          >
            <TranscriptSearchIcon />
          </IconButton>
          <IconButton
            elevated
            className={styles.conversationToggle}
            onClick={() => setConversationViewEnabled((enabled) => !enabled)}
            label={
              conversationViewEnabled
                ? t("toolbarConversationViewDisable")
                : t("toolbarConversationViewEnable")
            }
            aria-pressed={conversationViewEnabled}
          >
            <ConversationViewIcon />
          </IconButton>
        </div>
      )}
    </main>
  );
}
