import type {
  ProjectAppAddresses,
  ProjectAppInfo,
  ProjectAppView,
} from "@yep-anywhere/shared/project-service";
import { projectAppApi, type ProjectAppTarget } from "../api/projectApp";
import type { useLongPress } from "../hooks/useLongPress";
import { useI18n } from "../i18n";
import { ComposerMicAction } from "./ComposerMicAction";
import { LastViewIcon } from "./LastViewIcon";
import { ProjectAppGlyph } from "./ProjectAppGlyph";
import { Button, IconButton } from "./ui/Button";
import { ViewerWindowActions } from "./ViewerWindowActions";
import type { VoiceInputButtonRef } from "./VoiceInputButton";
import actions from "./ViewerWindowActions.module.css";

/** The bar's actions on the app: open elsewhere, talk about it, settings. */
export function ProjectAppBarActions({
  projectId,
  info,
  targetKind,
  appDeclared,
  livePreviewSupported,
  offerLatestArtifact,
  busy,
  voice,
  onVoice,
  onFullView,
  onSession,
  perform,
  onOpenTarget,
  onSettings,
  onReloadFrame,
}: {
  projectId: string;
  info: ProjectAppInfo | null;
  targetKind: ProjectAppTarget["target"] | undefined;
  appDeclared: boolean;
  livePreviewSupported: boolean;
  offerLatestArtifact: boolean;
  busy: boolean;
  voice: VoiceInputButtonRef | null | undefined;
  onVoice: (() => void) | undefined;
  onFullView: (() => void) | undefined;
  onSession: (() => void) | undefined;
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  onOpenTarget: (target: ProjectAppTarget) => void;
  onSettings: () => void;
  onReloadFrame: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <div className={actions.actions}>
        {onFullView && (
          <IconButton label={t("projectAppFullView")} onClick={onFullView}>
            <ProjectAppGlyph path="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
          </IconButton>
        )}
        {info?.canExecute && onSession && (
          <IconButton label={t("projectAppNewSession")} onClick={onSession}>
            <ProjectAppGlyph path="M12 4v16M4 12h16" />
          </IconButton>
        )}
        {info?.canExecute && (
          <ComposerMicAction voice={voice} onActivate={onVoice} />
        )}
        {info?.latestArtifact &&
          (offerLatestArtifact || targetKind === "artifact") && (
            // Always reachable: the controls offering it hide once a view loads.
            <IconButton
              label={t("projectAppLatest", {
                label: info.latestArtifact.label,
              })}
              aria-pressed={targetKind === "artifact"}
              disabled={targetKind === "artifact" && !appDeclared}
              onClick={() => {
                onOpenTarget(
                  targetKind === "artifact"
                    ? { target: "app" }
                    : {
                        target: "artifact",
                        artifactId: info.latestArtifact!.id,
                      },
                );
              }}
            >
              <LastViewIcon />
            </IconButton>
          )}
        {/* Settings hold sharing too. Everyone may see sharing status and
            copy its links; each control there is gated on its own right. */}
        <IconButton label={t("projectAppSettings")} onClick={onSettings}>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
          </svg>
        </IconButton>
      </div>
      {livePreviewSupported &&
        info?.livePreview &&
        info.canExecute &&
        targetKind === "app" && (
          <div className={actions.actions}>
            <Button
              variant="ghost"
              aria-pressed={info.mode === "live-preview"}
              disabled={
                busy ||
                (!!info.activeDeclaration && info.mode !== "live-preview")
              }
              onClick={() =>
                void perform(async () => {
                  await projectAppApi.action(
                    projectId,
                    info.mode === "live-preview" ? "stop" : "start",
                    info.mode === "live-preview"
                      ? {}
                      : { mode: "live-preview" },
                  );
                  onReloadFrame();
                })
              }
            >
              {t("projectAppLivePreview")}
            </Button>
          </div>
        )}
    </>
  );
}

/**
 * How reload treats a static app: it shows older files, reloads on every
 * change, reloads on the next one, or only watches.
 */
type ProjectAppReloadMode = "stale" | "auto" | "armed" | "watch";

/** Undefined for a view whose files are not watched. */
export function projectAppReloadMode({
  watching,
  stale,
  autoReload,
  reloadArmed,
}: {
  watching: boolean;
  stale: boolean;
  autoReload: boolean;
  reloadArmed: boolean;
}): ProjectAppReloadMode | undefined {
  if (!watching) return undefined;
  if (stale) return "stale";
  if (autoReload) return "auto";
  return reloadArmed ? "armed" : "watch";
}

const RELOAD_TITLES = {
  stale: "projectAppReloadNewer",
  auto: "projectAppReloadAuto",
  armed: "projectAppReloadArmed",
  watch: "projectAppReloadWatch",
} as const;

/** The shown view's link, restart and reload actions. */
export function ProjectAppWindowActions({
  view,
  url,
  info,
  busy,
  served,
  copyUrl,
  launchCopied,
  onCopied,
  restartPress,
  onRestart,
  reloadMode,
  onReload,
  onReloadHold,
}: {
  view: ProjectAppView;
  url: string;
  info: ProjectAppInfo | null;
  busy: boolean;
  /** The address whose stable link is copied instead of a launch link. */
  served: ProjectAppAddresses["reservations"][number] | undefined;
  copyUrl: () => Promise<string>;
  launchCopied: boolean;
  onCopied: () => void;
  restartPress: ReturnType<typeof useLongPress>;
  onRestart: () => void;
  reloadMode: ProjectAppReloadMode | undefined;
  onReload: () => void;
  onReloadHold: () => void;
}) {
  const { t } = useI18n();
  return (
    <ViewerWindowActions
      url={url}
      copyUrl={copyUrl}
      copyLink={info?.canCopyLink !== false}
      // Tinted while a handed-out link works: a served address, or the
      // launch link once copied, until a restart revokes it.
      copyLinkActive={!!served || launchCopied}
      onCopied={onCopied}
      afterCopyLink={
        // A restart revokes the launch link (a configured address is
        // left alone), so it sits beside the link it invalidates.
        view.kind === "service" &&
        info?.activeDeclaration &&
        info.canExecute && (
          <IconButton
            disabled={busy}
            label={t("projectAppRestart")}
            tooltip={t("projectAppRestartRevokes")}
            // A held press or right-click is deliberate enough to skip
            // the confirmation a stray tap gets.
            {...restartPress.handlers}
            onClick={restartPress.click(onRestart)}
          >
            <ProjectAppGlyph path="M12 3v8M7.5 6.5a7 7 0 1 0 9 0" />
          </IconButton>
        )
      }
      copyNotice={
        served
          ? `${t("projectAppServing")}: ${served.name}.${served.namespace}`
          : `${t("projectAppLinkWarning")} ${view.expiresAt ? t("projectAppExpires", { date: new Date(view.expiresAt).toLocaleString() }) : t("projectAppLaunchLifetime")}`
      }
      onReload={onReload}
      reloadState={reloadMode === "watch" ? undefined : reloadMode}
      reloadTitle={reloadMode && t(RELOAD_TITLES[reloadMode])}
      onReloadHold={reloadMode && onReloadHold}
      onMoveOut={() => {}}
    />
  );
}
