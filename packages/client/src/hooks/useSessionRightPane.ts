import type { ArtifactViewerStatus } from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Message } from "../types";
import { wasLoadedTrimmed } from "../lib/sessionDetail/trimmedBodyMerge";
import {
  collectToolUseOrigins,
  sessionToolUrlsWithOrigins,
  sessionVhostApp,
  type SessionVhostApp,
} from "../lib/sessionVhostApps";
import { useSessionRightPaneSetting } from "./useSessionRightPaneSetting";
import { sessionViewerUsesRightPane } from "../lib/sessionViewerPlacement";
import { type SessionApps, useSessionApps } from "../lib/sessionApps";
import { useProcesses } from "./useProcesses";
import { useSandboxSessionApps } from "./useSandboxSessionApps";
import { useVhostAccess } from "./useVhostAccess";
import { useVhostListener } from "./useVhostListener";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useRetainedVersionInfo } from "./useVersion";
import { serverHasCapability, SERVER_CAPABILITIES } from "@yep-anywhere/shared";
import {
  clearSessionViewer,
  presentSessionViewer,
  restoreSessionViewer,
  useSessionViewerController,
  setSessionViewerCloseAction,
} from "../lib/sessionViewerController";
import type { SessionViewerControllerState } from "../lib/sessionViewerTypes";

/** The pane shows one content viewer: a file, or a tool-detail panel. */
type PaneViewerState = Extract<
  SessionViewerControllerState,
  { kind: "file" | "panel" }
>;

type PaneApp = SessionVhostApp & { announcementId: string };
const PLAY_ANNOUNCEMENT_PREFIX = "play:";

/**
 * A saved viewer-activated app is the only app storage can seed. It was the
 * latest app when saved, so the history discovered next ranks below it.
 */
function emptyPane(key: string, saved?: SessionApps["latest"]) {
  const apps: PaneApp[] =
    saved?.announcementId?.startsWith(PLAY_ANNOUNCEMENT_PREFIX) &&
    saved.sourceUrl &&
    saved.url
      ? [{ ...saved, announcementId: saved.announcementId }]
      : [];
  return { key, apps, historyPending: true };
}

/** Session right pane discovery and selection; parked routes do no discovery. */
export function useSessionRightPane(
  key: string,
  messages: readonly Message[],
  suppliedConfig: ArtifactViewerStatus | undefined,
  active: boolean,
  sessionId: string,
  options: {
    /** Absent: this pane resolves no sandboxed session apps. */
    projectId?: string;
    /** False for a limited user, whom the operator app-links route refuses. */
    fetchAppLinks?: boolean;
    /** Stop failures outlive the pane, which closes before the request finishes. */
    onStopError?: (message: string) => void;
  } = {},
) {
  const { sessionRightPaneEnabled } = useSessionRightPaneSetting();
  const access = useVhostAccess(suppliedConfig, options.fetchAppLinks ?? true);
  const { processes } = useProcesses();
  const firewalled =
    Boolean(options.projectId) &&
    processes.find((process) => process.sessionId === sessionId)
      ?.sandboxEnforcement?.networkFirewall === true;
  const sessionApps = useSandboxSessionApps({
    projectId: options.projectId ?? "",
    sessionId,
    messages,
    config: access.config,
    firewalled,
    active,
  });
  const config = useMemo(
    () =>
      access.config && sessionApps
        ? { ...access.config, sessionApps }
        : access.config,
    [access.config, sessionApps],
  );
  const controller = useSessionViewerController();
  const runtime = useCurrentSourceRuntime();
  const version = useRetainedVersionInfo(runtime.sourceKey);
  const canKillVhost = serverHasCapability(
    version,
    SERVER_CAPABILITIES.vhostAppControl.name,
  );
  const {
    value: savedApps,
    saveLatest,
    dismiss: dismissApps,
  } = useSessionApps(key);
  const [killing, setKilling] = useState(false);
  const initialized = useRef(new Set<string>());
  const announced = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const pendingGrantChecks = useRef(new Set<string>());
  const [verifiedGrants, setVerifiedGrants] = useState<Record<string, boolean>>(
    {},
  );
  const canVerifyGrants = options.fetchAppLinks !== false;
  const [state, setState] = useState(() => emptyPane(key, savedApps.latest));
  const current = state.key === key ? state : emptyPane(key, savedApps.latest);
  if (state.key !== key) setState(current);
  const configRef = useRef(config);
  configRef.current = config;
  /**
   * A viewer's play activation is an app the session should remember: it
   * becomes the latest app so the App action recalls it after close, without
   * the reader having to minimize instead. A URL the pane cannot resolve as an
   * app would never be listed, so it is not recorded.
   */
  const announce = useCallback(
    (url: string, label: string) => {
      const app = sessionVhostApp(url, configRef.current, window.location.href);
      if (!app) return;
      const announcementId = `${PLAY_ANNOUNCEMENT_PREFIX}${app.url}`;
      setState((previous) => {
        if (previous.key !== key) return previous;
        return {
          ...previous,
          apps: [
            ...previous.apps.filter(
              (known) => known.announcementId !== announcementId,
            ),
            { ...app, label, announcementId },
          ],
        };
      });
    },
    [key],
  );

  useEffect(() => {
    if (!active || !config) return;
    const found = new Map<
      string,
      SessionVhostApp & { announcementId: string }
    >();
    const toolUseById = collectToolUseOrigins(messages);
    const initializing = !initialized.current.has(key);
    for (const message of messages) {
      // The server trims only finished, saved output. The row itself says so,
      // however late this pane first sees it.
      const historical = initializing || wasLoadedTrimmed(message);
      for (const raw of sessionToolUrlsWithOrigins(message, toolUseById)) {
        const app = sessionVhostApp(raw, config, window.location.href);
        const announcementId = `${message.uuid ?? message.id ?? "output"}:${raw}`;
        // Historical tool URLs stay historical even if bearer access, vhost
        // metadata or a sandbox mapping makes them resolvable only later.
        if (historical) announced.current.add(`vhost:${key}:${announcementId}`);
        if (app) found.set(announcementId, { ...app, announcementId });
      }
    }
    // Loaded history offers links, but cannot establish that an app is still alive.
    if (initializing) initialized.current.add(key);
    setState((previous) => {
      if (previous.key !== key) return previous;
      const known = new Set(previous.apps.map((app) => app.announcementId));
      const added = [...found.values()].filter(
        (app) => !known.has(app.announcementId),
      );
      const latest = added.at(-1);
      const changed = [...found.values()].some(
        (app) =>
          previous.apps.find(
            (knownApp) => knownApp.announcementId === app.announcementId,
          )?.url !== app.url,
      );
      if (!latest && !changed)
        return previous.historyPending
          ? { ...previous, historyPending: false }
          : previous;
      const retained = previous.apps.filter(
        (app) => !found.has(app.announcementId),
      );
      return {
        ...previous,
        historyPending: false,
        apps: previous.historyPending
          ? [...found.values(), ...retained]
          : [...retained, ...found.values()],
      };
    });
  }, [active, config, key, messages]);

  // Verify discovered artifact grant tokens against the server before
  // associating or auto-presenting them, so fixture/bogus/expired URLs never
  // hijack the session header or right pane. Limited users cannot call
  // `/api/artifacts/*` (403) and keep existing discovery behavior.
  useEffect(() => {
    if (!active || !canVerifyGrants) return;
    const tokens = new Set<string>();
    for (const app of current.apps) {
      if (
        !app.artifactToken ||
        app.announcementId.startsWith(PLAY_ANNOUNCEMENT_PREFIX) ||
        savedApps.dismissed.includes(app.announcementId)
      )
        continue;
      if (
        verifiedGrants[app.artifactToken] === undefined &&
        !pendingGrantChecks.current.has(app.artifactToken)
      ) {
        tokens.add(app.artifactToken);
      }
    }
    if (!tokens.size) return;
    for (const token of tokens) {
      pendingGrantChecks.current.add(token);
      void runtime.transport
        .fetch<{ valid?: boolean }>(
          `/artifacts/grants/${encodeURIComponent(token)}`,
        )
        .then((body) => {
          if (!mountedRef.current) return;
          const valid = body?.valid === true;
          setVerifiedGrants((prev) =>
            prev[token] === valid ? prev : { ...prev, [token]: valid },
          );
        })
        .catch((error: unknown) => {
          if (!mountedRef.current) return;
          const status =
            error && typeof error === "object" && "status" in error
              ? (error as { status?: unknown }).status
              : undefined;
          if (status === 404 || status === 403) {
            // Older server without the grant-check route, or limited user:
            // preserve legacy discovery behavior.
            setVerifiedGrants((prev) =>
              prev[token] === true ? prev : { ...prev, [token]: true },
            );
          }
        })
        .finally(() => {
          pendingGrantChecks.current.delete(token);
        });
    }
  }, [
    active,
    canVerifyGrants,
    current.apps,
    runtime.transport,
    savedApps.dismissed,
    verifiedGrants,
  ]);

  const apps = useMemo(
    () =>
      current.apps.filter(
        (app) =>
          !savedApps.dismissed.includes(app.announcementId) &&
          (!canVerifyGrants ||
            !app.artifactToken ||
            app.announcementId.startsWith(PLAY_ANNOUNCEMENT_PREFIX) ||
            verifiedGrants[app.artifactToken] === true) &&
          sessionVhostApp(app.sourceUrl, config, window.location.href)?.url ===
            app.url,
      ),
    [
      canVerifyGrants,
      current.apps,
      config,
      savedApps.dismissed,
      verifiedGrants,
    ],
  );
  const latest = apps.at(-1);
  useEffect(() => {
    if (!active) return;
    // Publish local discovery changes, never echo another tab's storage write.
    // Different transcript windows can legitimately have different latest apps.
    // A play-activated app keeps its id so a reopened session can seed it.
    saveLatest(
      latest
        ? latest.announcementId.startsWith(PLAY_ANNOUNCEMENT_PREFIX)
          ? latest
          : { ...latest, announcementId: undefined }
        : undefined,
    );
  }, [active, latest, saveLatest]);
  // Only a fresh tool announcement opens the pane. Mark every currently
  // eligible announcement as seen in the same batch so dismissing the newest
  // app never unexpectedly auto-opens an older one behind it.
  useEffect(() => {
    if (!active || !apps.length) return;
    let freshLatest: PaneApp | undefined;
    let freshLatestId: string | undefined;
    for (const app of apps) {
      if (app.announcementId.startsWith(PLAY_ANNOUNCEMENT_PREFIX)) continue;
      const id = `vhost:${key}:${app.announcementId}`;
      if (announced.current.has(id)) continue;
      announced.current.add(id);
      freshLatest = app;
      freshLatestId = id;
    }
    if (!freshLatest || !freshLatestId) return;
    if (sessionRightPaneEnabled)
      presentSessionViewer({
        id: freshLatestId,
        kind: "vhost",
        sessionId,
        label: freshLatest.label,
        url: freshLatest.url,
        sourceUrl: freshLatest.sourceUrl,
        artifactToken: freshLatest.artifactToken,
        openedBy: "session",
      });
  }, [active, apps, key, sessionId, sessionRightPaneEnabled]);
  const owned =
    controller?.kind === "vhost" &&
    controller.sessionId === sessionId &&
    controller.id.startsWith(`vhost:${key}:`)
      ? controller
      : undefined;
  const selected =
    sessionRightPaneEnabled && owned
      ? apps.find((app) => app.url === owned.url)
      : undefined;
  // A file viewer and a tool-detail panel occupy the pane on the same terms.
  const paneViewer: PaneViewerState | undefined =
    (controller?.kind === "file" || controller?.kind === "panel") &&
    controller.sessionId === sessionId &&
    sessionViewerUsesRightPane(controller)
      ? controller
      : undefined;
  const canKill = selected?.artifactToken ? true : canKillVhost;
  const viewerId = owned?.id;
  const minimized = owned?.minimized;
  // An artifact has no listener to poll: its pane closes without stopping a server.
  const vhostRow =
    active && canKillVhost && selected && !selected.artifactToken && !minimized
      ? config?.vhosts?.find(
          (row) => row.port === Number(new URL(selected.sourceUrl).port),
        )
      : undefined;
  const vhostName = vhostRow?.name;
  const selectedUrl = selected?.url;
  const listenerTarget = useMemo(
    () =>
      vhostName && selectedUrl
        ? { name: vhostName, url: selectedUrl }
        : undefined,
    [vhostName, selectedUrl],
  );
  const { listener, onFrameLoad } = useVhostListener(listenerTarget, viewerId);
  useEffect(() => {
    if (owned && !selected) clearSessionViewer(owned.id);
  }, [owned, selected]);
  const select = useCallback(
    (url: string) => {
      const app = apps.find((app) => app.url === url);
      if (!app || !sessionRightPaneEnabled) return false;
      const id = `vhost:${key}:${url}`;
      presentSessionViewer({
        id,
        kind: "vhost",
        sessionId,
        label: app.label,
        url,
        sourceUrl: app.sourceUrl,
        artifactToken: app.artifactToken,
      });
      restoreSessionViewer(id);
      return true;
    },
    [apps, sessionRightPaneEnabled, key, sessionId],
  );
  const kill = async () => {
    if (!canKill || !selected || killing) return;
    setKilling(true);
    if (!selected.artifactToken)
      dismissApps(current.apps.map((app) => app.announcementId));
    // Dismiss immediately; a pending stop request must not hold the pane open.
    owned?.close();
    try {
      if (!selected.artifactToken) {
        if (
          !listener ||
          listener.viewerId !== owned?.id ||
          listener.url !== selected.url ||
          listener.error
        )
          throw new Error(
            "App listener has not been identified; reopen the app to retry",
          );
        await runtime.transport.fetch(
          `/artifacts/vhosts/${encodeURIComponent(listener.name)}/stop`,
          { method: "POST", body: JSON.stringify({ token: listener.token }) },
        );
      }
    } catch (error) {
      options.onStopError?.(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setKilling(false);
    }
  };
  const killRef = useRef(kill);
  killRef.current = kill;
  const invokeKill = useCallback(() => {
    void killRef.current();
  }, []);
  useEffect(() => {
    if (!owned) return;
    // Stopping a live app is destructive; dismissing an artifact view is not.
    setSessionViewerCloseAction(
      owned.id,
      canKill
        ? {
            label: owned.artifactToken
              ? "sessionViewerClose"
              : "sessionRightPaneKill",
            destructive: !owned.artifactToken,
            busy: killing,
            run: invokeKill,
          }
        : undefined,
    );
  }, [owned, canKill, invokeKill, killing]);
  return {
    config,
    apps,
    selected,
    paneViewer,
    copyUrl:
      selected && !selected.artifactToken
        ? (sessionVhostApp(
            selected.sourceUrl,
            config,
            window.location.href,
            "public",
          )?.url ?? selected.url)
        : selected?.url,
    onFrameLoad,
    frameKey: owned?.id,
    appStatus:
      canKillVhost && selected && !selected.artifactToken
        ? listener?.viewerId !== owned?.id
          ? "checking"
          : listener?.error
            ? "error"
            : listener?.token
              ? "ready"
              : "unavailable"
        : undefined,
    appError: listener?.viewerId === owned?.id ? listener?.error : undefined,
    expanded: !!(selected || paneViewer) && !controller?.minimized,
    enabled: sessionRightPaneEnabled,
    select,
    announce,
    dismiss: useCallback(
      (announcementId: string) => {
        dismissApps([announcementId]);
        if (
          owned &&
          apps.find((app) => app.announcementId === announcementId)?.url ===
            owned.url
        ) {
          owned.close();
        }
      },
      [apps, dismissApps, owned],
    ),
    dismissAll: useCallback(() => {
      dismissApps(current.apps.map((app) => app.announcementId));
      owned?.close();
    }, [current.apps, dismissApps, owned]),
    hide: () => (paneViewer ?? owned)?.minimize(),
    close: () => (paneViewer ?? owned)?.close(),
    canKill,
    killing,
    kill,
  };
}
