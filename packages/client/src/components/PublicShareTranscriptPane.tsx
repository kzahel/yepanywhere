import type {
  PublicSessionShareMode,
  PublicShareDelegationMember,
  PublicShareLinkedFileMode,
} from "@yep-anywhere/shared";
import {
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { To } from "react-router-dom";
import {
  isPublicShareLocalAppHref,
  type PublicShareContextValue,
  PublicShareProvider,
  rewritePublicShareLocalAppHref,
  rewritePublicShareLocalAppLinks,
} from "../contexts/PublicShareContext";
import { PublicShareDelegationProvider } from "../contexts/PublicShareDelegationContext";
import { SessionMetadataProvider } from "../contexts/SessionMetadataContext";
import { SharedSubagentLaunchProvider } from "../contexts/SubagentLaunchContext";
import type { PublicShareMemberState } from "../hooks/usePublicShareTranscripts";
import { useI18n } from "../i18n";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import type { GetSessionResult } from "../lib/sourceRuntimeTypes";
import type { Message } from "../types";
import { MessageList } from "./MessageList";
import styles from "./PublicShareTranscriptPane.module.css";
import { Banner } from "./ui/Banner";

const NO_MEMBERS: readonly PublicShareDelegationMember[] = [];

export function getPublicShareCautionKey(
  mode: PublicSessionShareMode | null,
): "publicShareLiveSecretWarning" | "publicShareReadOnlySecretCaution" | null {
  if (mode === "live") {
    return "publicShareLiveSecretWarning";
  }
  if (mode === "frozen") {
    return "publicShareReadOnlySecretCaution";
  }
  return null;
}

function getAnchorFromEventTarget(
  target: EventTarget | null,
): HTMLAnchorElement | null {
  if (!(target instanceof Element)) {
    return null;
  }
  return target.closest("a[href]");
}

/**
 * Points this pane's file links at the share, and says so when one leads
 * outside it. Viewers opened from the pane render elsewhere in the body, and
 * belong to the pane on screen; other panes keep their own links, since the
 * same relative path can name a file in another project.
 */
function useShareFileLinks({
  active,
  grant,
  onUnavailable,
}: {
  active: boolean;
  grant: PublicShareContextValue | null;
  onUnavailable: () => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const pane = paneRef.current;
    if (!active || !grant || !pane) {
      return;
    }

    const rewriteLinks = () => {
      rewritePublicShareLocalAppLinks(pane, grant);
      for (const element of document.body.children) {
        if (!element.contains(pane)) {
          rewritePublicShareLocalAppLinks(element, grant);
        }
      }
    };
    const handleActivation = (event: MouseEvent) => {
      const anchor = getAnchorFromEventTarget(event.target);
      if (!anchor) {
        return;
      }
      const refuse = () => {
        event.preventDefault();
        event.stopPropagation();
        onUnavailable();
      };
      if (anchor.getAttribute("data-ya-private-project-file-link") === "true") {
        refuse();
        return;
      }
      const href = anchor.getAttribute("href");
      if (!href) {
        return;
      }
      const rewritten = rewritePublicShareLocalAppHref(href, grant);
      if (rewritten) {
        anchor.setAttribute("href", rewritten);
        anchor.setAttribute("data-public-share-file-link", "true");
        return;
      }
      if (isPublicShareLocalAppHref(href)) {
        refuse();
      }
    };

    rewriteLinks();
    const observer = new MutationObserver(rewriteLinks);
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("click", handleActivation, true);
    document.addEventListener("auxclick", handleActivation, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("click", handleActivation, true);
      document.removeEventListener("auxclick", handleActivation, true);
    };
  }, [active, grant, onUnavailable]);
  return paneRef;
}

/**
 * One included session's transcript. A pane that is not on screen stays laid
 * out beneath the one that is, so its position, open rows and search are
 * where the reader left them.
 */
export const PublicShareTranscriptPane = memo(
  function PublicShareTranscriptPane({
    memberKey,
    state,
    active,
    shareGrant,
    members,
    memberLink,
    mode,
    linkedFileMode,
    conversationViewEnabled,
    followButtonTarget,
    scrollSnapshots,
    onLoadOlder,
    onReadOlderSearchPage,
    placeholder,
  }: {
    memberKey: string;
    state: PublicShareMemberState | undefined;
    active: boolean;
    /** The link's own grant; the pane adds its member and project. */
    shareGrant: PublicShareContextValue | null;
    /** Null in a share of one session. */
    members: readonly PublicShareDelegationMember[] | null;
    memberLink: (key: string) => To | null;
    mode: PublicSessionShareMode | null;
    linkedFileMode?: PublicShareLinkedFileMode;
    conversationViewEnabled: boolean;
    followButtonTarget: HTMLElement | null;
    /** Outlives the pane, for a member whose pane was let go. */
    scrollSnapshots: Map<string, SessionRouteScrollSnapshot>;
    onLoadOlder: (memberKey: string) => Promise<void>;
    onReadOlderSearchPage: (
      memberKey: string,
      cursor: string,
    ) => Promise<GetSessionResult>;
    /** Shown until the transcript arrives. */
    placeholder: ReactNode;
  }) {
    const { t } = useI18n();
    const transcript = state?.transcript ?? null;
    const response = transcript?.response;
    const projectId = response?.share.source.projectId ?? null;
    const [linkNotice, setLinkNotice] = useState<string | null>(null);
    const [initialScrollSnapshot] = useState(
      () => scrollSnapshots.get(memberKey) ?? null,
    );
    const grant = useMemo<PublicShareContextValue | null>(
      () =>
        shareGrant && {
          ...shareGrant,
          projectId,
          memberKey,
          outsideMedia: mode === "live",
        },
      [memberKey, mode, projectId, shareGrant],
    );
    const paneRef = useShareFileLinks({
      active,
      grant,
      onUnavailable: useCallback(
        () => setLinkNotice(t("publicShareLocalFileLinksUnavailable")),
        [t],
      ),
    });
    const delegation = useMemo(
      () => members && { members, currentKey: memberKey, memberLink },
      [memberKey, memberLink, members],
    );
    const loadOlder = useCallback(
      () => onLoadOlder(memberKey),
      [memberKey, onLoadOlder],
    );
    const readOlderSearchPage = useCallback(
      (cursor: string) => onReadOlderSearchPage(memberKey, cursor),
      [memberKey, onReadOlderSearchPage],
    );
    const keepScrollSnapshot = useCallback(
      (snapshot: SessionRouteScrollSnapshot) => {
        scrollSnapshots.set(memberKey, snapshot);
      },
      [memberKey, scrollSnapshots],
    );
    const cautionKey = getPublicShareCautionKey(mode);
    const olderCursor = transcript?.olderCursor ?? null;

    return (
      <div
        ref={paneRef}
        className={`${styles.pane}${active ? "" : ` ${styles.parked}`}`}
        data-public-share-pane={memberKey}
        aria-hidden={active ? undefined : true}
      >
        <section
          className={styles.scroll}
          data-public-share-scroll={active || undefined}
        >
          {cautionKey && (
            <Banner tone="warning" role="note" className={styles.caution}>
              {t(cautionKey)}
            </Banner>
          )}
          {mode === "frozen" && linkedFileMode === "live" && (
            <Banner tone="warning" role="note" className={styles.caution}>
              {t("publicShareFrozenLinkedFilesLiveWarning")}
            </Banner>
          )}
          {linkNotice && (
            <Banner className={styles.notice}>{linkNotice}</Banner>
          )}
          {response && grant ? (
            <PublicShareProvider value={grant}>
              <PublicShareDelegationProvider value={delegation}>
                <SharedSubagentLaunchProvider
                  members={members ?? NO_MEMBERS}
                  parentKey={memberKey}
                >
                  <SessionMetadataProvider
                    projectId={response.share.source.projectId}
                    projectPath={null}
                    sessionId={response.share.source.sessionId}
                  >
                    <MessageList
                      messages={response.session.messages as Message[]}
                      provider={response.session.provider}
                      conversationViewEnabledOverride={conversationViewEnabled}
                      conversationViewStateKey={`${grant.relayUsername}:${grant.secret}:${memberKey}`}
                      hasOlderMessages={olderCursor !== null}
                      olderMessagesCursor={olderCursor}
                      totalMessageCount={transcript?.totalMessageCount}
                      loadingOlder={state?.loadingOlder}
                      onLoadOlderMessages={loadOlder}
                      onReadOlderSearchPage={
                        olderCursor === null ? undefined : readOlderSearchPage
                      }
                      initialScrollSnapshot={initialScrollSnapshot}
                      onScrollSnapshotChange={keepScrollSnapshot}
                      inert={!active}
                      showFollowButton={active && mode === "live"}
                      followButtonPortalTarget={followButtonTarget}
                    />
                  </SessionMetadataProvider>
                </SharedSubagentLaunchProvider>
              </PublicShareDelegationProvider>
            </PublicShareProvider>
          ) : (
            placeholder
          )}
        </section>
      </div>
    );
  },
);
