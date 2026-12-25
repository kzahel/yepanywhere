import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import type { ProjectAppAddresses } from "@yep-anywhere/shared/project-service";
import { projectAppApi } from "../api/projectApp";
import type { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { ViewerWindowActions } from "./ViewerWindowActions";
import { Button } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { confirmDialog } from "./ui/ConfirmDialog";
import { Field, TextInput } from "./ui/Field";
import styles from "./ProjectAppViewer.module.css";

/** The viewer owns the edits, so they survive closing its settings. */
interface ProjectAppAddressControlsProps {
  projectId: string;
  addresses: ProjectAppAddresses;
  version: ReturnType<typeof useVersion>["version"];
  /** The app runs as a process and is not running, so its address is dead. */
  processAppStopped: boolean;
  canStartApp: boolean;
  processApp: boolean;
  busy: boolean;
  name: string;
  setName: (name: string) => void;
  publicAccess: boolean | undefined;
  setPublicAccess: (publicAccess: boolean | undefined) => void;
  autoStartChoice: boolean | undefined;
  setAutoStartChoice: (enabled: boolean | undefined) => void;
  perform: (operation: () => Promise<unknown>) => Promise<void>;
  onReloadFrame: () => void;
}

type AddressRowProps = ProjectAppAddressControlsProps & {
  row: ProjectAppAddresses["reservations"][number];
};

/** Who may reach this server's own address, and whether it is served. */
function ServingControls({
  projectId,
  addresses,
  version,
  canStartApp,
  processApp,
  busy,
  publicAccess,
  setPublicAccess,
  autoStartChoice,
  setAutoStartChoice,
  perform,
  onReloadFrame,
  row,
}: AddressRowProps) {
  const { t } = useI18n();
  return (
    <>
      {row.privateOnly ? (
        <p>{t("projectAppPrivateOnly")}</p>
      ) : (
        <Checkbox
          className={styles.checkLabel}
          label={t("projectAppPublic")}
          checked={publicAccess ?? row.public}
          disabled={busy}
          onCheckedChange={setPublicAccess}
        />
      )}
      {!row.privateOnly &&
        publicAccess !== undefined &&
        publicAccess !== row.public && (
          <Button
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await projectAppApi.addressAction(projectId, "serve", {
                  serving: row.serving,
                  public: publicAccess,
                });
                setPublicAccess(undefined);
              })
            }
          >
            {t("projectAppSaveAccess")}
          </Button>
        )}
      <Button
        disabled={busy}
        onClick={() =>
          void perform(async () => {
            // Serving a stopped process app would only
            // publish "not serving", so start it first.
            const startFirst = !row.serving && canStartApp;
            if (startFirst) await projectAppApi.action(projectId, "start");
            await projectAppApi.addressAction(projectId, "serve", {
              serving: !row.serving,
              public: row.public,
            });
            if (startFirst) onReloadFrame();
          })
        }
      >
        {t(
          row.serving
            ? "projectAppUnserve"
            : canStartApp
              ? "projectAppStartAndServe"
              : "projectAppServe",
        )}
      </Button>
      {addresses.autoStart &&
        processApp &&
        serverHasCapability(
          version,
          SERVER_CAPABILITIES.projectAppAutoStart.name,
        ) && (
          <>
            <Checkbox
              className={styles.checkLabel}
              label={t("projectAppAutoStart")}
              checked={autoStartChoice ?? addresses.autoStart.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => {
                // Show the choice at once; the refreshed
                // addresses then confirm or revert it.
                setAutoStartChoice(enabled);
                void perform(() =>
                  projectAppApi.addressAction(projectId, "auto-start", {
                    enabled,
                  }),
                ).finally(() => setAutoStartChoice(undefined));
              }}
            />
            {addresses.autoStart.paused && (
              <p role="status">
                {t("projectAppAutoStartPaused", {
                  error: addresses.autoStart.paused,
                })}
              </p>
            )}
          </>
        )}
    </>
  );
}

function AddressRow(props: AddressRowProps) {
  const {
    projectId,
    addresses,
    version,
    processAppStopped,
    busy,
    perform,
    row,
  } = props;
  const { t } = useI18n();
  const current = row.namespace === addresses.namespace;
  return (
    <div>
      <p>
        <strong>
          {row.name}.{row.namespace}
        </strong>{" "}
        · {row.owner} ·{" "}
        {t(
          current
            ? row.serving
              ? "projectAppServing"
              : "projectAppReserved"
            : "projectAppPreviousNamespace",
        )}{" "}
        · {t(row.public ? "projectAppPublic" : "projectAppPrivate")}
      </p>
      {row.url &&
        serverHasCapability(
          version,
          SERVER_CAPABILITIES.projectAppAddressLinks.name,
        ) && (
          <div className={styles.addressLink}>
            <a href={row.url} target="_blank" rel="noopener noreferrer">
              {row.url}
            </a>
            <ViewerWindowActions
              url={row.url}
              moveOut={false}
              copyLabel={t("fileLinkMenuCopyViewerLink")}
            />
          </div>
        )}
      {row.serving &&
        current &&
        processAppStopped &&
        (addresses.autoStart?.enabled && !addresses.autoStart.paused ? (
          <p role="status">
            {t("projectAppServedStoppedAutoStart", {
              address: `${row.name}.${row.namespace}`,
            })}
          </p>
        ) : (
          <p role="status" className={styles.servedStopped}>
            {t("projectAppServedStopped", {
              address: `${row.name}.${row.namespace}`,
            })}
          </p>
        ))}
      {!addresses.canPublish && !row.public && current && (
        <p>{t("projectAppPublicNeedsAdministrator")}</p>
      )}
      {addresses.canPublish && (
        <>
          {current && <ServingControls {...props} />}
          {(addresses.canRelease ?? addresses.canPublish) && (
            <Button
              variant="danger-outline"
              disabled={busy}
              onClick={async () => {
                if (
                  await confirmDialog({
                    title: t("projectAppReleaseConfirmTitle"),
                    message: t("projectAppReleaseConfirm", {
                      address: `${row.name}.${row.namespace}`,
                    }),
                    confirmLabel: t("projectAppRelease"),
                    tone: "danger",
                  })
                )
                  void perform(() =>
                    projectAppApi.addressAction(projectId, "release", {
                      namespace: row.namespace,
                    }),
                  );
              }}
            >
              {t("projectAppRelease")}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

/** The app's reserved addresses: serve, share, release, or reserve one. */
export function ProjectAppAddressControls(
  props: ProjectAppAddressControlsProps,
) {
  const { projectId, addresses, busy, name, setName, perform } = props;
  const { t } = useI18n();
  return (
    <fieldset>
      <legend>{t("projectAppAddress")}</legend>
      {addresses.reservations.map((row) => (
        <AddressRow key={`${row.namespace}/${row.name}`} {...props} row={row} />
      ))}
      {!addresses.reservations.some(
        (row) => row.namespace === addresses.namespace,
      ) &&
        addresses.canReserve && (
          <>
            <Field label={t("projectAppName")} className={styles.field}>
              <TextInput
                value={name}
                placeholder={`${addresses.requiredPrefix}canvas`}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Button
              variant="primary"
              disabled={busy || !name.trim()}
              onClick={() =>
                void perform(() =>
                  projectAppApi.addressAction(projectId, "reserve", {
                    name,
                  }),
                )
              }
            >
              {t("projectAppReserve")}
            </Button>
            <p>{t("projectAppReserveHint")}</p>
          </>
        )}
    </fieldset>
  );
}
