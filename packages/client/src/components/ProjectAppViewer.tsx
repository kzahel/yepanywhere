import {
  ARTIFACT_SANDBOX,
  SERVED_APP_FRAME_ALLOW,
  SERVED_APP_SANDBOX,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type {
  ProjectAppInfo,
  ProjectAppView,
  ProjectAppAddresses,
} from "@yep-anywhere/shared/project-service";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ComposerInsertContext } from "../contexts/ComposerInsertContext";
import { useOptionalToastContext } from "../contexts/ToastContext";
import { writeClipboardText } from "../lib/clipboard";
import { useSourceContextMenu } from "./SourceContextMenu";
import { projectAppApi, type ProjectAppTarget } from "../api/projectApp";
import { useArtifactTabHandoff } from "../hooks/useArtifactTabHandoff";
import { useLongPress } from "../hooks/useLongPress";
import { useVersion } from "../hooks/useVersion";
import { activityBus } from "../lib/activityBus";
import { UI_KEYS } from "../lib/storageKeys";
import {
  appTabUrl,
  artifactAudience,
  artifactTabUrl,
} from "../lib/artifactPreview";
import type { VoiceInputButtonRef } from "./VoiceInputButton";
import { AppViewerToolbar } from "./AppViewerToolbar";
import { LastViewIcon } from "./LastViewIcon";
import { ProjectAppIcon } from "./ProjectAppIcon";
import { Banner } from "./ui/Banner";
import { ButtonBase, IconButton } from "./ui/Button";
import { confirmDialog } from "./ui/ConfirmDialog";
import {
  ProjectAppBarActions,
  projectAppReloadMode,
  ProjectAppWindowActions,
} from "./ProjectAppBarActions";
import {
  ProjectAppControls,
  ProjectAppShareControls,
} from "./ProjectAppControls";
import { ProjectAppAddressControls } from "./ProjectAppAddressControls";
import { ProjectAppGlyph } from "./ProjectAppGlyph";
import { ProjectAppLocationTrail } from "./ProjectAppLocationTrail";
import actions from "./ViewerWindowActions.module.css";
import styles from "./ProjectAppViewer.module.css";
import { useI18n } from "../i18n";
import {
  ACCESS_QUERY,
  appCommentText,
  framePageLink,
  locationCrumbs,
  type ProjectAppFrameMessage,
  type ProjectAppRepoLocation,
  reportedPage,
  reportedRepoLocation,
} from "../lib/projectAppFrameLocation";
import { redirectReachable, redirectView } from "../lib/projectAppRedirect";

/** What an app's page posts to name the page its frame is showing. */
const APP_LOCATION_MESSAGE = "yep-anywhere:app-location";
/** YA's answer: whether the bar shows that page's whole path. */
const APP_LOCATION_SHOWN_MESSAGE = "yep-anywhere:app-location-shown";

/** While a project agent works, how often an open static app is checked. */
const STATIC_WATCH_INTERVAL_MS = 2000;
/** How long checks continue after the project's agents stop working. */
const STATIC_WATCH_TAIL_MS = 20_000;

/** The same full-height app surface in a project's main pane or a session pane. */
export function ProjectAppViewer({
  projectId,
  initialTarget,
  onTarget,
  onBack,
  onSession,
  voice,
  onVoice,
  initialSettings = false,
  onFullView,
  presentation = "viewer",
  offerLatestArtifact = true,
  projectName,
  onInfoChanged,
  onAddressesChanged,
  onComment,
}: {
  projectId: string;
  initialTarget?: ProjectAppTarget;
  onTarget?: (target: ProjectAppTarget) => void;
  onBack?: () => void;
  onSession?: () => void;
  voice?: VoiceInputButtonRef | null;
  onVoice?: () => void;
  initialSettings?: boolean;
  /** Offered in a session pane: fill the whole window with the app. */
  onFullView?: () => void;
  /** Inline project settings use the same controls without opening an app. */
  presentation?: "viewer" | "settings";
  /** False where the host already offers an artifact, such as a session's App. */
  offerLatestArtifact?: boolean;
  /** Names the app in its bar; the server's view label is generic. */
  projectName?: string;
  onInfoChanged?: (info: ProjectAppInfo) => void;
  onAddressesChanged?: (addresses: ProjectAppAddresses) => void;
  onComment?: (text: string) => void;
}) {
  const { version } = useVersion();
  const { t } = useI18n();
  const insertDraft = useContext(ComposerInsertContext);
  const comment = onComment ?? insertDraft;
  const commentRef = useRef(comment);
  commentRef.current = comment;
  const canComment = Boolean(comment);
  const toast = useOptionalToastContext();
  const pathMenu = useSourceContextMenu(t, {
    menu: t("projectPathActions"),
  });
  const [repoLocation, setRepoLocation] =
    useState<ProjectAppRepoLocation | null>(null);
  const copyPath = (path: string) => {
    void writeClipboardText(path).then((copied) =>
      toast?.showToast(
        t(copied ? "inlineCodeCopied" : "inlineCodeCopyFailed"),
        copied ? "success" : "error",
      ),
    );
  };
  const pathActions = (path: string) => [
    {
      label: t("fileLinkMenuCopyProjectRelativePath"),
      onSelect: () => copyPath(path),
    },
    ...(comment
      ? [
          {
            label: t("projectPathComment"),
            onSelect: () => {
              comment(`${path}\n\n`);
            },
          },
        ]
      : []),
  ];
  const viewerRef = useRef<HTMLElement>(null);
  const supported = serverHasCapability(
    version,
    SERVER_CAPABILITIES.projectService.name,
  );
  const addressesSupported = serverHasCapability(
    version,
    SERVER_CAPABILITIES.projectAppReservations.name,
  );
  const [info, setInfo] = useState<ProjectAppInfo | null>(null);
  const livePreviewSupported = serverHasCapability(
    version,
    SERVER_CAPABILITIES.projectLivePreview.name,
  );
  const startCommandEditable = serverHasCapability(
    version,
    SERVER_CAPABILITIES.projectAppStartCommand.name,
  );
  const directServing = serverHasCapability(
    version,
    SERVER_CAPABILITIES.projectAppDirectServing.name,
  );
  // The start command being edited, one argument per line; null when not editing.
  const [commandDraft, setCommandDraft] = useState<string | null>(null);
  const [target, setTarget] = useState<ProjectAppTarget | undefined>(
    initialTarget,
  );
  const [view, setView] = useState<ProjectAppView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettings] = useState(initialSettings);
  const settings = presentation === "settings" || settingsOpen;
  const [share, setShare] = useState<ProjectAppView | null>(null);
  const [addresses, setAddresses] = useState<ProjectAppAddresses | null>(null);
  const [name, setName] = useState("");
  const [publicAccess, setPublicAccess] = useState<boolean>();
  const [autoStartChoice, setAutoStartChoice] = useState<boolean>();
  const [reload, setReload] = useState(0);
  const reloadFrame = () => setReload((value) => value + 1);
  // The launch (view id) whose link was copied; a restart starts a new launch.
  const [copiedLaunch, setCopiedLaunch] = useState<string | null>(null);
  // The static app's change stamp when the frame loaded; a newer one means
  // the frame shows stale content.
  const [shownStamp, setShownStamp] = useState<string>();
  const autoReloadKey = `${UI_KEYS.projectAppAutoReload}:${projectId}`;
  const [autoReload, setAutoReload] = useState(
    () => localStorage.getItem(autoReloadKey) === "1",
  );
  // A plain reload with nothing new waits to reload once on the next change.
  const [reloadArmed, setReloadArmed] = useState(false);
  const audience = artifactAudience(window.location.hostname);
  const refresh = useCallback(async () => {
    const next = await projectAppApi.info(projectId);
    setInfo(next);
    return next;
  }, [projectId]);
  useEffect(() => {
    if (!supported) return;
    let active = true;
    void projectAppApi
      .info(projectId)
      .then((next) => {
        if (!active) return;
        setInfo(next);
        setTarget(
          (previous) =>
            previous ??
            (next.declaration || next.activeDeclaration || next.direct?.redirect
              ? { target: "app" }
              : next.latestArtifact
                ? { target: "artifact", artifactId: next.latestArtifact.id }
                : undefined),
        );
      })
      .catch((reason: Error) => active && setError(reason.message));
    return () => {
      active = false;
    };
  }, [projectId, supported]);
  const targetKind = target?.target;
  const artifactId = target?.artifactId;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload deliberately renews the view grant even when its target is unchanged.
  useEffect(() => {
    if (!supported || !targetKind || presentation === "settings") return;
    let active = true;
    setView(null);
    setError("");
    void (async () => {
      // The stamp is read before opening, so a change racing the open shows
      // as newer content rather than going unnoticed.
      const before =
        targetKind === "app" ? await projectAppApi.info(projectId) : null;
      const redirect = before?.direct?.redirect;
      // Opening still starts a declared process even when its redirect
      // wins: that address reaches the same app through its host port.
      const opened =
        !redirect || before?.declaration
          ? projectAppApi
              .open(projectId, { target: targetKind, artifactId }, audience)
              .then(
                (view) => ({ view }),
                (reason: Error) => ({ reason }),
              )
          : null;
      let next: ProjectAppView;
      if (redirect && (await redirectReachable(redirect)))
        next = redirectView(projectId, redirect);
      else if (opened !== null) {
        const result = await opened;
        if ("reason" in result) throw result.reason;
        next = result.view;
      } else
        throw new Error(
          t("projectAppRedirectUnreachable", { redirect: redirect ?? "" }),
        );
      if (!active) return;
      setShownStamp(before?.updatedAt);
      setView(next);
    })().catch((reason: Error) => active && setError(reason.message));
    return () => {
      active = false;
    };
  }, [
    projectId,
    targetKind,
    artifactId,
    audience,
    supported,
    reload,
    presentation,
  ]);
  useEffect(() => {
    if (target) onTarget?.(target);
  }, [target, onTarget]);
  // A cross-origin frame's location is unreadable, so an app that wants its
  // page shown in the bar posts it; only this frame's own origin counts.
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const attachFrame = useCallback((element: HTMLIFrameElement | null) => {
    frameRef.current = element;
    setFrame(element);
  }, []);
  const [frameLocation, setFrameLocation] = useState<URL | null>(null);
  const viewUrl = view?.url;
  // The page the frame last reported, under its view's own link, so a reload
  // of the same view stays on it instead of returning to the entry.
  const shownPage = useRef<{ viewId: string; url: string } | null>(null);
  useEffect(() => {
    if (view && frameLocation)
      shownPage.current = {
        viewId: view.id,
        url: framePageLink(view.url, view.url, frameLocation),
      };
  }, [view, frameLocation]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Read once per frame mount; later reports must not remount it.
  const frameSrc = useMemo(
    () =>
      view && shownPage.current?.viewId === view.id
        ? shownPage.current.url
        : view?.url,
    [view?.id, view?.url, reload],
  );
  // The sandboxed frame cannot show a PDF; its hand-off page asks for a tab.
  // A service is its own origin, while static apps and artifacts are grants.
  useArtifactTabHandoff(
    frame,
    viewUrl,
    view?.kind === "service" ? appTabUrl : artifactTabUrl,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: A reload remounts the frame, whose page reports itself again.
  useEffect(() => {
    setFrameLocation(null);
    setRepoLocation(null);
    if (!viewUrl) return;
    const origin = new URL(viewUrl, window.location.href).origin;
    const receive = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      if (event.origin !== origin) return;
      const data = event.data as ProjectAppFrameMessage | null;
      if (data?.type === "yep-anywhere:app-comment") {
        const text = appCommentText(data);
        if (text !== null) commentRef.current?.(text);
        return;
      }
      if (data?.type !== APP_LOCATION_MESSAGE || typeof data.href !== "string")
        return;
      const page = reportedPage(data.href, origin);
      if (!page) return;
      setFrameLocation(page);
      setRepoLocation(reportedRepoLocation(data, page));
      frameRef.current?.contentWindow?.postMessage(
        { type: "yep-anywhere:app-comment-ready", enabled: canComment },
        origin,
      );
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [viewUrl, reload, canComment]);
  // A crumb opens its path in the frame under the view's own access link.
  const openFramePath = (path: string) => {
    if (!viewUrl || !frameRef.current) return;
    const link = new URL(viewUrl, window.location.href);
    const next = new URL(path, link.origin);
    const token = link.searchParams.get(ACCESS_QUERY);
    if (token) next.searchParams.set(ACCESS_QUERY, token);
    frameRef.current.src = next.href;
  };
  const crumbs =
    targetKind === "app" && frameLocation
      ? locationCrumbs(frameLocation.pathname)
      : [];
  // The page hides its own crumbs while framed; tell it when the bar's trail
  // is clipped (narrow bars, phones), so it shows them instead.
  const crumbsRef = useRef<HTMLElement>(null);
  const hasCrumbs = crumbs.length > 0;
  useEffect(() => {
    const trail = crumbsRef.current;
    if (!hasCrumbs || !trail || !viewUrl || !frameLocation) return;
    const origin = new URL(viewUrl, window.location.href).origin;
    let answered: boolean | null = null;
    const answer = () => {
      const shown =
        trail.clientWidth > 0 && trail.scrollWidth <= trail.clientWidth + 1;
      if (shown === answered) return;
      answered = shown;
      frameRef.current?.contentWindow?.postMessage(
        { type: APP_LOCATION_SHOWN_MESSAGE, shown },
        origin,
      );
    };
    answer();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(answer);
    observer.observe(trail);
    return () => observer.disconnect();
  }, [hasCrumbs, viewUrl, frameLocation]);
  // The bar shows whether the app is shared and copies its served address,
  // so addresses load with the app and refresh when settings open.
  useEffect(() => {
    if (!addressesSupported) return;
    let active = true;
    void projectAppApi
      .addresses(projectId)
      .then((next) => {
        if (active) setAddresses(next);
      })
      // Only open settings report a failure; the bar just lacks the status.
      .catch((reason: Error) => active && settings && setError(reason.message));
    return () => {
      active = false;
    };
  }, [projectId, settings, addressesSupported]);
  async function perform(operation: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await operation();
      const next = await refresh();
      onInfoChanged?.(next);
      if (addressesSupported) {
        const nextAddresses = await projectAppApi.addresses(projectId);
        setAddresses(nextAddresses);
        onAddressesChanged?.(nextAddresses);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  // A running app reads its start-time configuration again only from a fresh
  // process, in the same mode. The fresh launch also signs a new launch link,
  // which is how that link is revoked.
  async function restart() {
    await projectAppApi.action(projectId, "stop");
    await projectAppApi.action(
      projectId,
      "start",
      info?.mode === "live-preview" ? { mode: "live-preview" } : {},
    );
    reloadFrame();
  }
  const openTarget = (next: ProjectAppTarget) => {
    setTarget(next);
    setSettings(false);
  };
  const restartPress = useLongPress(() => void perform(restart));
  async function confirmRestart() {
    if (
      await confirmDialog({
        title: t("projectAppRestartConfirmTitle"),
        message: t("projectAppRestartConfirm"),
        confirmLabel: t("projectAppRestart"),
      })
    )
      await perform(restart);
  }
  // The restart tooltip warns that the link stops working.
  const details = settings;
  const declaration = info?.activeDeclaration ?? info?.declaration;
  const served = addresses?.reservations.find(
    (row) => row.namespace === addresses.namespace && row.serving,
  );
  // The served address is the app's stable link; the view URL is a launch grant.
  const servedUrl =
    targetKind === "app" &&
    served?.url &&
    serverHasCapability(
      version,
      SERVER_CAPABILITIES.projectAppAddressLinks.name,
    )
      ? served.url
      : undefined;
  // A copied link goes to someone else, so a local page copies the public
  // link when sharing is allowed, minted only on copy; Open in new tab keeps
  // the local one. The copy also names the page the crumbs show.
  const resolveCopyUrl = async (): Promise<string> => {
    if (!view || !target) throw new Error("No app view to copy");
    let base = servedUrl;
    if (!base && audience === "local" && info?.canShare) {
      try {
        base = (await projectAppApi.open(projectId, target, "public")).url;
      } catch {
        // Without a public link, the local one still works for this user.
      }
    }
    return framePageLink(base ?? view.url, view.url, frameLocation);
  };
  const declaredArgv =
    info?.declaration && "start" in info.declaration
      ? info.declaration.start.argv
      : undefined;
  const saveCommand = (expected: string[], draft: string) =>
    perform(async () => {
      const argv = draft.split("\n").filter((line) => line.length > 0);
      setInfo(await projectAppApi.setStartCommand(projectId, expected, argv));
      setCommandDraft(null);
    });
  // A served address reaches a process app only while it runs; a static app
  // is served from its files with no process.
  const processAppStopped =
    !!info &&
    !info.activeDeclaration &&
    info.declaration?.where.kind === "process";
  const canStartApp = processAppStopped && (info.canStart ?? info.canExecute);
  // A static app is its files, so YA can tell when the shown frame is stale.
  const watching =
    presentation === "viewer" &&
    targetKind === "app" &&
    view?.kind === "static" &&
    shownStamp !== undefined;
  const stale =
    watching && info?.updatedAt !== undefined && info.updatedAt !== shownStamp;
  const reloadMode = projectAppReloadMode({
    watching,
    stale,
    autoReload,
    reloadArmed,
  });
  // Files change when something works on them, so readings follow that work:
  // while an agent in this project is mid-turn and briefly after, and when
  // the user returns to the page (perhaps from an editor). Otherwise the
  // viewer reads nothing.
  useEffect(() => {
    if (!watching) return;
    const working = new Set<string>();
    let tailUntil = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (document.visibilityState !== "visible") return;
      // A missed reading only delays the hint; a later one retries.
      void projectAppApi.info(projectId).then(setInfo, () => {});
    };
    const schedule = () => {
      clearTimeout(timer);
      if (working.size === 0 && Date.now() >= tailUntil) return;
      timer = setTimeout(() => {
        check();
        schedule();
      }, STATIC_WATCH_INTERVAL_MS);
    };
    const stopActivity = activityBus.on("process-state-changed", (event) => {
      if (event.projectId !== projectId) return;
      if (event.activity === "in-turn") working.add(event.sessionId);
      else {
        working.delete(event.sessionId);
        tailUntil = Date.now() + STATIC_WATCH_TAIL_MS;
        check();
      }
      schedule();
    });
    const returned = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", returned);
    window.addEventListener("focus", returned);
    return () => {
      clearTimeout(timer);
      stopActivity();
      document.removeEventListener("visibilitychange", returned);
      window.removeEventListener("focus", returned);
    };
  }, [watching, projectId]);
  useEffect(() => {
    if (!stale || !(autoReload || reloadArmed)) return;
    setReloadArmed(false);
    setReload((value) => value + 1);
  }, [stale, autoReload, reloadArmed]);
  return (
    <section
      ref={viewerRef}
      className={
        presentation === "settings" ? styles.inlineSettings : styles.viewer
      }
      aria-label={t("projectAppTitle")}
    >
      {presentation === "viewer" && (
        <AppViewerToolbar viewerRef={viewerRef}>
          <div className={actions.actions}>
            <IconButton
              label={t("projectAppBack")}
              onClick={() => {
                if (details) {
                  setSettings(false);
                } else if (targetKind === "artifact" && declaration) {
                  // An artifact opened from the controls sits over the
                  // project's own app, so Back returns to it.
                  setTarget({ target: "app" });
                } else {
                  onBack?.();
                }
              }}
            >
              <ProjectAppGlyph path="M15 5l-7 7 7 7" />
            </IconButton>
          </div>
          <span className={styles.title}>
            {/* Home: the app at its entry route, from an artifact or a page
                navigated within the app. Back keeps the frame's own history. */}
            <ButtonBase
              className={styles.home}
              title={t("projectAppHome")}
              disabled={!declaration}
              onClick={() => {
                if (targetKind === "artifact") {
                  setTarget({ target: "app" });
                  return;
                }
                void refresh().catch((reason: Error) =>
                  setError(reason.message),
                );
                // Home goes to the app's entry, not the page it is on.
                shownPage.current = null;
                reloadFrame();
              }}
            >
              <ProjectAppIcon />
              <span className={styles.titleText}>
                {projectName ??
                  (targetKind === "artifact" ? undefined : view?.label) ??
                  t("projectAppLabel")}
              </span>
            </ButtonBase>
            {targetKind === "artifact" && view && (
              <>
                <LastViewIcon />
                <span className={styles.titleText}>{view.label}</span>
              </>
            )}
            <ProjectAppLocationTrail
              crumbs={crumbs}
              crumbsRef={crumbsRef}
              repoLocation={repoLocation}
              pathMenu={pathMenu}
              pathActions={pathActions}
              onCopyPath={copyPath}
              onOpenPath={openFramePath}
            />
          </span>
          <ProjectAppBarActions
            projectId={projectId}
            info={info}
            targetKind={targetKind}
            appDeclared={!!declaration}
            livePreviewSupported={livePreviewSupported}
            offerLatestArtifact={offerLatestArtifact}
            busy={busy}
            voice={voice}
            onVoice={onVoice}
            onFullView={onFullView}
            onSession={onSession}
            perform={perform}
            onOpenTarget={openTarget}
            onSettings={() => {
              setSettings(true);
              void refresh().catch((reason: Error) => setError(reason.message));
            }}
            onReloadFrame={reloadFrame}
          />
          {view && (
            <ProjectAppWindowActions
              view={view}
              url={framePageLink(view.url, view.url, frameLocation)}
              info={info}
              busy={busy}
              served={servedUrl ? served : undefined}
              copyUrl={resolveCopyUrl}
              launchCopied={copiedLaunch === view.id}
              onCopied={() => setCopiedLaunch(view.id)}
              restartPress={restartPress}
              onRestart={() => void confirmRestart()}
              reloadMode={reloadMode}
              onReload={() => {
                void refresh().catch((reason: Error) =>
                  setError(reason.message),
                );
                // Nothing new yet: also reload once when something is.
                if (watching && !stale && !autoReload) setReloadArmed(true);
                reloadFrame();
              }}
              onReloadHold={() => {
                const next = !autoReload;
                if (next) localStorage.setItem(autoReloadKey, "1");
                else localStorage.removeItem(autoReloadKey);
                setAutoReload(next);
                setReloadArmed(false);
              }}
            />
          )}
        </AppViewerToolbar>
      )}
      <div className={styles.details} hidden={!details && !!view && !error}>
        {!supported ? (
          <p>{t("projectAppUpdateRequired")}</p>
        ) : (
          <>
            {error && (
              <Banner tone="error" compact>
                {error}
              </Banner>
            )}
            {(!view || settings) && (
              <ProjectAppControls
                projectId={projectId}
                presentation={presentation}
                info={info}
                declaration={declaration ?? undefined}
                declaredArgv={declaredArgv}
                livePreviewSupported={livePreviewSupported}
                startCommandEditable={startCommandEditable}
                directServing={directServing}
                busy={busy}
                commandDraft={commandDraft}
                onCommandDraft={setCommandDraft}
                onSaveCommand={saveCommand}
                perform={perform}
                restart={restart}
                onInfo={setInfo}
                onOpenTarget={openTarget}
                onReloadFrame={reloadFrame}
              />
            )}
            {settings && presentation === "viewer" && info && (
              <ProjectAppShareControls
                info={info}
                share={share}
                disabled={busy || !target}
                onCreateLink={() =>
                  void perform(async () => {
                    setShare(
                      await projectAppApi.open(projectId, target!, "public"),
                    );
                  })
                }
              />
            )}
            {details && addresses?.enabled && (
              <ProjectAppAddressControls
                projectId={projectId}
                addresses={addresses}
                version={version}
                processAppStopped={processAppStopped}
                canStartApp={!!canStartApp}
                processApp={declaration?.where.kind === "process"}
                busy={busy}
                name={name}
                setName={setName}
                publicAccess={publicAccess}
                setPublicAccess={setPublicAccess}
                autoStartChoice={autoStartChoice}
                setAutoStartChoice={setAutoStartChoice}
                perform={perform}
                onReloadFrame={reloadFrame}
              />
            )}
          </>
        )}
      </div>
      {view && (
        <iframe
          key={`${view.id}:${reload}`}
          ref={attachFrame}
          hidden={details}
          className={styles.frame}
          title={view.label}
          src={frameSrc ?? view.url}
          sandbox={
            view.kind === "service" ? SERVED_APP_SANDBOX : ARTIFACT_SANDBOX
          }
          allow={view.kind === "service" ? SERVED_APP_FRAME_ALLOW : undefined}
          referrerPolicy="no-referrer"
        />
      )}
      {pathMenu.menu}
    </section>
  );
}
