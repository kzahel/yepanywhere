import {
  ARTIFACT_SANDBOX,
  serverHasCapability,
  SERVER_CAPABILITIES,
} from "@yep-anywhere/shared";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { ShareableResourceContextMenu } from "./ShareableResourceContextMenu";
import { useSessionAppAnnouncer } from "./SessionAppLinks";
import { ViewerModeToggle } from "./ViewerModeToggle";
import { useScriptlessPreviewLinks } from "../hooks/useScriptlessPreviewLinks";
import { useArtifactGrant } from "../hooks/useArtifactGrant";
import { useArtifactScroll } from "../hooks/useArtifactScroll";
import { useArtifactTabHandoff } from "../hooks/useArtifactTabHandoff";
import { useI18n } from "../i18n";
import {
  createScriptlessHtmlPreviewDocument,
  prepareScriptlessHtmlPreview,
  SCRIPTLESS_PREVIEW_SANDBOX,
} from "../lib/scriptlessHtmlPreview";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useRetainedVersionInfo } from "../hooks/useVersion";
import { useLocalFileScope } from "../hooks/useLocalFileScope";
import { useOptionalSessionMetadata } from "../contexts/SessionMetadataContext";
import {
  reclaimArtifactPreviewLeases,
  retainArtifactPreviewLease,
} from "../lib/artifactPreviewLeaseCleanup";
import type { SourceTransport } from "../lib/transport/types";
import {
  artifactPreviewEntry,
  type ArtifactPreviewLease,
  MANAGED_ARTIFACT_PARENTS,
} from "../lib/managedArtifactViewer";
import { ManagedArtifactPreview } from "./ManagedArtifactPreview";
import { Button } from "./ui/Button";
import { Banner } from "./ui/Banner";
import styles from "./ArtifactPreview.module.css";
import type { ArtifactPreviewProps } from "./artifactPreviewTypes";
import {
  autoRunLocalHtmlPreview,
  isLocalHtmlPreview,
} from "../lib/localHtmlPreview";

export function ArtifactPreview(props: ArtifactPreviewProps) {
  const runtime = useCurrentSourceRuntime();
  // Native capabilities arrive with hello. A retained cached version must not
  // leave the pane on its initial fallback after that source becomes ready.
  const statusStore = useMemo(
    () => ({
      subscribe: (listener: () => void) =>
        runtime.transport.status.subscribe(listener),
      getSnapshot: () =>
        runtime.transport.capabilities.openHtmlPreview
          ? 2
          : (runtime.transport.capabilities.packagedArtifactViewerVersion ?? 0),
    }),
    [runtime.transport],
  );
  const packagedViewerVersion = useSyncExternalStore(
    statusStore.subscribe,
    statusStore.getSnapshot,
    statusStore.getSnapshot,
  );
  const nativePreview = runtime.transport.capabilities.openHtmlPreview;
  const version = useRetainedVersionInfo(runtime.sourceKey);
  const share = usePublicShareContext();
  const managed =
    share === null &&
    (MANAGED_ARTIFACT_PARENTS.has(location.origin) ||
      (location.origin === "https://appassets.androidplatform.net" &&
        packagedViewerVersion === 1)) &&
    /Chrome|Chromium|Edg\//.test(navigator.userAgent) &&
    !version?.artifactViewer?.publicOrigin &&
    serverHasCapability(version, SERVER_CAPABILITIES.artifactRelayPreview.name);
  if (nativePreview && share === null)
    return (
      <NativeArtifactPreview
        {...props}
        open={nativePreview}
        supportsFiles={
          runtime.transport.capabilities.scopedPreviewFiles === true &&
          serverHasCapability(
            version,
            SERVER_CAPABILITIES.artifactRelayPreview.name,
          )
        }
      />
    );
  return managed ? (
    <ManagedArtifactPreview {...props} />
  ) : (
    <ConfiguredArtifactPreview {...props} />
  );
}

function NativeArtifactPreview(
  props: ArtifactPreviewProps & {
    open: NonNullable<SourceTransport["capabilities"]["openHtmlPreview"]>;
    supportsFiles: boolean;
  },
) {
  const { t } = useI18n();
  const runtime = useCurrentSourceRuntime();
  const sessionId = useLocalFileScope()?.sessionId;
  const projectPath = useOptionalSessionMetadata()?.files.projectPath;
  const pending = useRef<AbortController | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  // A mounted viewer can change files or hosts while its native sheet is open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing the file scope must retire its grant.
  useEffect(
    () => () => pending.current?.abort(),
    [runtime, props.path, props.documentPath, props.projectId, sessionId],
  );
  const show = async (interactive: boolean) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setFailed(false);
    let release: (() => Promise<void>) | undefined;
    try {
      let resources: { id: string; sessionId?: string } | undefined;
      if (props.supportsFiles) {
        const base = sessionId
          ? `/sessions/${encodeURIComponent(sessionId)}/artifact-previews`
          : "/artifact-previews";
        await reclaimArtifactPreviewLeases(
          runtime.sourceKey,
          runtime.transport,
        );
        controller.signal.throwIfAborted();
        const lease = await runtime.transport.fetch<ArtifactPreviewLease>(
          base,
          {
            method: "POST",
            body: JSON.stringify({
              path: artifactPreviewEntry(
                props.documentPath ?? props.path,
                sessionId,
                projectPath,
              ),
              projectId: props.projectId,
            }),
          },
        );
        release = await retainArtifactPreviewLease(
          runtime.sourceKey,
          base,
          lease,
          runtime.transport,
        );
        resources = { id: lease.id, sessionId };
      }
      controller.signal.throwIfAborted();
      const html =
        interactive || resources
          ? props.html
          : createScriptlessHtmlPreviewDocument(props.html, props.documentPath);
      await props.open(
        html,
        props.title,
        interactive,
        resources,
        controller.signal,
      );
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      await release?.().catch(() => {});
      pending.current = null;
      setBusy(false);
    }
  };
  return (
    <div className={styles.toolbar}>
      <Button size="small" disabled={busy} onClick={() => void show(false)}>
        {t("artifactOpenIsolatedPreview")}
      </Button>
      <Button size="small" disabled={busy} onClick={() => void show(true)}>
        {t("artifactRun")}
      </Button>
      {failed && <span role="alert">{t("artifactNativePreviewFailed")}</span>}
    </div>
  );
}

function ConfiguredArtifactPreview(props: ArtifactPreviewProps) {
  const { t } = useI18n();
  const { transport } = useCurrentSourceRuntime();
  // Sample on open. Changing the preference must not start already open files.
  const [attempt, setAttempt] = useState<number | "auto">(() =>
    props.autoStart
      ? 1
      : /\.html?$/i.test(props.path) && autoRunLocalHtmlPreview.read()
        ? "auto"
        : 0,
  );
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const { origin, grant, busy, failed, frameBlocked } = useArtifactGrant(
    props.path,
    props.projectId,
    attempt,
  );
  // A running preview is an App the session should be able to recall from
  // its App action after the viewer closes, minimized or not.
  const announceApp = useSessionAppAnnouncer();
  // Rendering reparses a possibly multi-megabyte document; do it per source.
  const scriptlessDocument = useMemo(
    () => prepareScriptlessHtmlPreview(props.html, props.documentPath),
    [props.html, props.documentPath],
  );
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const running = Boolean(grant);
  const localUrl =
    grant &&
    isLocalHtmlPreview(transport, origin) &&
    new URL(grant.url).origin === origin
      ? grant.url
      : undefined;
  const { onLocalGrant } = props;
  useEffect(() => {
    onLocalGrant?.(localUrl);
    return () => onLocalGrant?.(undefined);
  }, [localUrl, onLocalGrant]);
  useArtifactTabHandoff(running ? frame : null, grant?.url);
  const onArtifactLoad = useArtifactScroll(
    grant?.url ?? JSON.stringify([props.projectId, props.path]),
    props.reloadKey ?? 0,
  );
  const { onFindSource } = props;
  useEffect(() => {
    onFindSource?.(frame ? { kind: running ? "agent" : "frame", frame } : null);
  }, [frame, running, onFindSource]);
  useEffect(() => () => onFindSource?.(null), [onFindSource]);
  useScriptlessPreviewLinks(frame, running, props.onLocalResourceLink);
  useEffect(() => {
    if (grant) announceApp(grant.url, props.title);
  }, [grant, props.title, announceApp]);

  const controls = origin && (props.showControls !== false || failed) && (
    <div className={styles.toolbar}>
      <ViewerModeToggle
        mode="interactive"
        source={{ path: props.path, projectId: props.projectId }}
        artifact
        active={Boolean(grant)}
        scriptsPaused={!grant && !busy && scriptlessDocument.hasScripts}
        href={localUrl}
        disabled={busy}
        onToggle={() =>
          grant
            ? setAttempt(0)
            : setAttempt((value) => (value === "auto" ? 2 : value + 1))
        }
        onContextMenu={
          grant
            ? (event) => {
                event.preventDefault();
                setMenu({ x: event.clientX, y: event.clientY });
              }
            : undefined
        }
        label={t(
          grant
            ? "artifactStop"
            : busy
              ? "artifactChecking"
              : failed
                ? "artifactRetry"
                : "artifactRun",
        )}
      />
      {failed && <span role="status">{t("artifactUnavailable")}</span>}
    </div>
  );
  const runningMenu = menu && grant && (
    <RunningPreviewMenu
      x={menu.x}
      y={menu.y}
      grantUrl={grant.url}
      path={props.path}
      projectId={props.projectId}
      onClose={() => setMenu(null)}
      onStop={() => setAttempt(0)}
    />
  );
  return (
    <div className={`${styles.preview} ${props.className ?? ""}`}>
      {props.toolbarHost ? createPortal(controls, props.toolbarHost) : controls}
      {runningMenu}
      {props.showControls === false && busy && (
        <div className={styles.status} role="status">
          {t("artifactChecking")}
        </div>
      )}
      {props.autoStart && !origin && (
        <Banner tone="warning" className={styles.message}>
          {t("artifactUnavailable")}
        </Banner>
      )}
      {grant && frameBlocked ? (
        <Banner
          tone="warning"
          role="alert"
          className={styles.message}
          actions={
            <a
              className={styles.openLink}
              href={grant.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("artifactOpenTab")}
            </a>
          }
        >
          {t("artifactFrameBlocked")}
        </Banner>
      ) : grant ? (
        <iframe
          key={`${grant.id}:${props.reloadKey ?? 0}`}
          onLoad={onArtifactLoad}
          ref={setFrame}
          className={styles.frame}
          title={props.title}
          aria-label={props.title}
          sandbox={ARTIFACT_SANDBOX}
          referrerPolicy="no-referrer"
          src={grant.url}
        />
      ) : (
        <iframe
          ref={setFrame}
          className={styles.frame}
          title={props.title}
          aria-label={props.title}
          sandbox={SCRIPTLESS_PREVIEW_SANDBOX}
          referrerPolicy="no-referrer"
          srcDoc={scriptlessDocument.srcDoc}
          onLoad={onArtifactLoad}
        />
      )}
    </div>
  );
}

/**
 * Right-click on the running toggle: open the grant in a tab, copy a public
 * URL, or stop. The public URL is the file's public file share in play form,
 * the same link the File Viewer's share dialog copies while the preview runs.
 * It is never a public artifact grant, which would expose the file's whole
 * directory with no way to list or revoke it.
 */
function RunningPreviewMenu({
  x,
  y,
  grantUrl,
  path,
  projectId,
  onClose,
  onStop,
}: {
  x: number;
  y: number;
  grantUrl: string;
  path: string;
  projectId: string | undefined;
  onClose: () => void;
  onStop: () => void;
}) {
  const { t } = useI18n();
  return (
    <ShareableResourceContextMenu
      x={x}
      y={y}
      canStartNewSession={false}
      onClose={onClose}
      onOpen={() => window.open(grantUrl, "_blank", "noopener,noreferrer")}
      fileTarget={projectId ? { projectId, path } : undefined}
      share={projectId ? { projectId, path, form: "play" } : undefined}
      onStop={onStop}
      stopLabel={t("artifactStop")}
    />
  );
}
