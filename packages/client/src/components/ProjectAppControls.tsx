import type {
  ProjectAppInfo,
  ProjectAppView,
} from "@yep-anywhere/shared/project-service";
import { projectAppApi, type ProjectAppTarget } from "../api/projectApp";
import { useI18n } from "../i18n";
import { LastViewIcon } from "./LastViewIcon";
import { ProjectAppDirectServing } from "./ProjectAppDirectServing";
import { ViewerWindowActions } from "./ViewerWindowActions";
import { Button } from "./ui/Button";
import { Field, Textarea } from "./ui/Field";
import styles from "./ProjectAppViewer.module.css";

type AppDeclaration = NonNullable<ProjectAppInfo["declaration"]>;

interface ProjectAppControlsProps {
  projectId: string;
  presentation: "viewer" | "settings";
  info: ProjectAppInfo | null;
  /** The running app's declaration, else the one the next start runs. */
  declaration: AppDeclaration | undefined;
  /** The start command `app.json` declares, which is what editing changes. */
  declaredArgv: string[] | undefined;
  livePreviewSupported: boolean;
  startCommandEditable: boolean;
  directServing: boolean;
  busy: boolean;
  /** The start command being edited, one argument per line; null when not. */
  commandDraft: string | null;
  onCommandDraft: (draft: string | null) => void;
  onSaveCommand: (expected: string[], draft: string) => Promise<void>;
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  restart: () => Promise<void>;
  onInfo: (info: ProjectAppInfo) => void;
  onOpenTarget: (target: ProjectAppTarget) => void;
  onReloadFrame: () => void;
}

/** The start command, with its editor for whoever may change it. */
function ProjectAppCommand({
  info,
  command,
  declaredArgv,
  startCommandEditable,
  busy,
  commandDraft,
  onCommandDraft,
  onSaveCommand,
}: ProjectAppControlsProps & { command: string }) {
  const { t } = useI18n();
  const canEditCommand =
    startCommandEditable && !!declaredArgv && !!info?.canExecute;
  return commandDraft === null || !declaredArgv ? (
    <>
      <code>{command}</code>
      {canEditCommand && (
        <Button
          variant="ghost"
          size="small"
          className={styles.commandEdit}
          disabled={busy}
          onClick={() => onCommandDraft(declaredArgv!.join("\n"))}
        >
          {t("projectAppCommandEdit")}
        </Button>
      )}
    </>
  ) : (
    // Not a form: Settings > Apps wraps this panel in
    // its own, and HTML forms cannot nest.
    <div
      role="group"
      aria-label={t("projectAppCommand")}
      className={styles.commandEditor}
    >
      <Field label={t("projectAppCommandHint")} className={styles.commandField}>
        <Textarea
          mono
          value={commandDraft}
          rows={Math.min(12, commandDraft.split("\n").length + 1)}
          spellCheck={false}
          onChange={(event) => onCommandDraft(event.target.value)}
        />
      </Field>
      <div>
        <Button
          variant="primary"
          disabled={busy || !commandDraft.trim()}
          onClick={() => void onSaveCommand(declaredArgv, commandDraft)}
        >
          {t("projectAppCommandSave")}
        </Button>
        <Button disabled={busy} onClick={() => onCommandDraft(null)}>
          {t("projectAppCommandCancel")}
        </Button>
      </div>
    </div>
  );
}

/** An app's state and declaration, with the actions that start and stop it. */
export function ProjectAppControls(props: ProjectAppControlsProps) {
  const {
    projectId,
    presentation,
    info,
    declaration,
    declaredArgv,
    livePreviewSupported,
    directServing,
    busy,
    perform,
    restart,
    onInfo,
    onOpenTarget,
    onReloadFrame,
  } = props;
  const { t } = useI18n();
  // The file's command is what the next start runs; a changed one is flagged
  // as needing a restart below.
  const command = (
    declaredArgv ??
    (declaration && "start" in declaration ? declaration.start.argv : undefined)
  )?.join(" ");
  return (
    <>
      <p>
        {info
          ? t("projectAppState", { state: info.state })
          : t("projectAppLoading")}
      </p>
      {info?.error && <p>{info.error}</p>}
      {info?.restartRequired && <p>{t("projectAppChanged")}</p>}
      {livePreviewSupported &&
        info?.livePreview &&
        info.canExecute &&
        !info.activeDeclaration && (
          <Button
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await projectAppApi.action(projectId, "start", {
                  mode: "live-preview",
                });
                onReloadFrame();
              })
            }
          >
            {t("projectAppLivePreview")}
          </Button>
        )}
      {info &&
        (info.activeDeclaration
          ? info.canExecute
          : (info.canStart ?? info.canExecute) &&
            info.declaration?.where.kind === "process") && (
          <Button
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await projectAppApi.action(
                  projectId,
                  info.activeDeclaration ? "stop" : "start",
                );
                onReloadFrame();
              })
            }
          >
            {t(
              busy
                ? "projectAppWorking"
                : info.activeDeclaration
                  ? "projectAppStop"
                  : "projectAppStart",
            )}
          </Button>
        )}
      {info?.activeDeclaration && info.canExecute && (
        <Button
          disabled={busy}
          title={t("projectAppRestartTitle")}
          onClick={() => void perform(restart)}
        >
          {t("projectAppRestart")}
        </Button>
      )}
      {info?.state === "none" && !info.latestArtifact && (
        <p>{t("projectAppEmpty")}</p>
      )}
      {declaration && (
        <dl>
          <dt>{t("projectAppDirectory")}</dt>
          <dd>
            <code>
              {declaration.where.kind === "static"
                ? declaration.where.root
                : declaration.where.cwd}
            </code>
          </dd>
          <dt>{t("projectAppEntry")}</dt>
          <dd>
            <code>{declaration.where.entry}</code>
          </dd>
          {command && (
            <>
              <dt>{t("projectAppCommand")}</dt>
              <dd>
                <ProjectAppCommand {...props} command={command} />
              </dd>
            </>
          )}
        </dl>
      )}
      {directServing && info && (
        <ProjectAppDirectServing
          projectId={projectId}
          info={info}
          busy={busy}
          perform={perform}
          onInfo={onInfo}
        />
      )}
      {presentation === "viewer" && info?.latestArtifact && (
        <Button
          onClick={() => {
            onOpenTarget({
              target: "artifact",
              artifactId: info.latestArtifact!.id,
            });
          }}
        >
          <LastViewIcon />
          {t("projectAppLatest", {
            label: info.latestArtifact.label,
          })}
        </Button>
      )}
      {presentation === "viewer" &&
        (info?.declaration || info?.activeDeclaration) && (
          <Button onClick={() => onOpenTarget({ target: "app" })}>
            {t("projectAppLabel")}
          </Button>
        )}
      {info?.removedFrom.map((row) => (
        <p key={row.username}>
          {t("projectAppRemoved", {
            username: row.username,
            date: new Date(row.at).toLocaleString(),
          })}{" "}
          <Button
            variant="ghost"
            size="small"
            disabled={busy}
            onClick={() =>
              void perform(() =>
                projectAppApi.action(projectId, "restore", {
                  username: row.username,
                }),
              )
            }
          >
            {t("projectAppRestore")}
          </Button>
        </p>
      ))}
    </>
  );
}

/** Makes a public link to the app, or says why nobody can. */
export function ProjectAppShareControls({
  info,
  share,
  disabled,
  onCreateLink,
}: {
  info: ProjectAppInfo;
  /** The public view last opened here, whose link is offered. */
  share: ProjectAppView | null;
  disabled: boolean;
  onCreateLink: () => void;
}) {
  const { t } = useI18n();
  if (!info.canShare) {
    // Only an administrator can act on why sharing is unavailable.
    return info.canPublish ? <p>{t("projectAppShareUnavailable")}</p> : null;
  }
  return (
    <>
      <p>{t("projectAppLinkWarning")}</p>
      <Button disabled={disabled} onClick={onCreateLink}>
        {t("projectAppCreateLink")}
      </Button>
      {share && (
        <>
          <p>
            {share.expiresAt
              ? t("projectAppExpires", {
                  date: new Date(share.expiresAt).toLocaleString(),
                })
              : t("projectAppLaunchLifetime")}
          </p>
          <ViewerWindowActions url={share.url} onMoveOut={() => {}} />
        </>
      )}
    </>
  );
}
