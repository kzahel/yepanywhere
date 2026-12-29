import rowsStyles from "./SettingsRows.module.css";
import {
  AGENT_SERVER_ACCESS_CAPABILITY,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import {
  AgentApiSettings,
  AgentSessionMcpSetting,
  AgentServerAccessSetting,
  ApprovalAuditSetting,
} from "./AgentAccessSettings";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api } from "../../api/client";
import {
  DEFAULT_FILE_ACCESS,
  type FileAccessInfo,
  type FileAccessSettings,
} from "../../api/fileAccess";
import { Banner } from "../../components/ui/Banner";
import { Button } from "../../components/ui/Button";
import { TextInput } from "../../components/ui/Field";
import { Switch } from "../../components/ui/Switch";
import { isConnectionImpactDeclined } from "../../api/connectionImpact";
import { useOptionalAuth } from "../../contexts/AuthContext";
import { useOptionalRemoteConnection } from "../../contexts/RemoteConnectionContext";
import { useConnectionImpactConfirmation } from "../../hooks/useConnectionImpactConfirmation";
import { useLocalAuthControls } from "../../hooks/useLocalAuthControls";
import { useNetworkBinding } from "../../hooks/useNetworkBinding";
import { useServerInfo } from "../../hooks/useServerInfo";
import { useServerSettings } from "../../hooks/useServerSettings";
import { useVersion } from "../../hooks/useVersion";
import { useI18n } from "../../i18n";
import { SettingsItem } from "./SettingsItem";
import { useSettingsPaneTitle } from "./SettingsPaneTitleContext";
import { HideInSettingsSearch } from "./SettingsSearchContext";
import { SettingsSection } from "./SettingsSection";
import { useSettingsUndo } from "./SettingsUndoContext";
import { FileAccessSettingsItem } from "./FileAccessSettingsItem";
import {
  cloneFileAccessSettings,
  customFoldersDiffer,
  fileAccessEquals,
  type FileAccessForm,
  fileAccessFormToSettings,
  settingsToFileAccessForm,
} from "./fileAccessForm";
import { LocalAccessListenerFields } from "./LocalAccessListenerFields";
import {
  LocalAccessPasswordBlock,
  type StagedPasswordAction,
} from "./LocalAccessPasswordBlock";
import { LocalAccessStatus } from "./LocalAccessStatus";
import { LOCAL_PASSWORD_MIN_LENGTH } from "./localPasswordFeedback";
import styles from "./LocalAccessSettings.module.css";

type ListenerBinding = NonNullable<
  ReturnType<typeof useNetworkBinding>["binding"]
>;

/** Which listener fields differ from the server, skipping command-line ones. */
function listenerDraftChanges(
  binding: ListenerBinding,
  draft: {
    localhostPort: string;
    networkEnabled: boolean;
    effectiveInterface: string;
  },
) {
  const { localhost, network } = binding;
  return {
    port:
      !localhost.overriddenByCli &&
      Number(draft.localhostPort) !== localhost.port,
    network:
      !network.overriddenByCli && draft.networkEnabled !== network.enabled,
    interface:
      !network.overriddenByCli &&
      draft.networkEnabled &&
      draft.effectiveInterface !== (network.host ?? ""),
  };
}

function stagedPasswordAction(
  authEnabled: boolean,
  requirePassword: boolean,
  password: string,
): StagedPasswordAction {
  if (!authEnabled) return requirePassword ? "enable" : null;
  if (!requirePassword) return "disable";
  return password.length > 0 ? "change" : null;
}

/** The session's own logout: a cookie login or this Remote Access link. */
function LocalAccessLogout({
  auth,
  remoteConnection,
}: {
  auth: ReturnType<typeof useOptionalAuth>;
  remoteConnection: ReturnType<typeof useOptionalRemoteConnection>;
}) {
  const { t } = useI18n();
  return (
    <>
      {auth?.authEnabled && auth.isAuthenticated && (
        <div className={rowsStyles.group} data-settings-group>
          <SettingsItem
            id="local-access-logout"
            label={t("remoteAccessLogoutTitle")}
            description={t("localAccessLogoutDescription")}
          >
            <Button variant="danger" onClick={auth.logout}>
              {t("remoteAccessLogout")}
            </Button>
          </SettingsItem>
        </div>
      )}
      {remoteConnection && (
        <div className={rowsStyles.group} data-settings-group>
          <SettingsItem
            id="local-access-remote-logout"
            label={t("remoteAccessLogoutTitle")}
            description={t("localAccessRemoteLogoutDescription")}
          >
            <Button
              variant="danger"
              onClick={() => remoteConnection.disconnect()}
            >
              {t("remoteAccessLogout")}
            </Button>
          </SettingsItem>
        </div>
      )}
    </>
  );
}

export function LocalAccessSettings() {
  const { t } = useI18n();
  useSettingsPaneTitle(t("settingsLocalAccessTitle"));
  const wholeDiskWarningId = useId();
  // Direct (cookie) and Remote Access clients see the same controls; only the
  // session's own logout differs (topics/connection-safe-settings.md).
  const auth = useOptionalAuth();
  const remoteConnection = useOptionalRemoteConnection();
  const localAuth = useLocalAuthControls();
  const confirmImpact = useConnectionImpactConfirmation();
  const { serverInfo, loading: serverInfoLoading } = useServerInfo();
  const { version: versionInfo } = useVersion();
  const {
    binding,
    loading: bindingLoading,
    applying,
    updateBinding,
  } = useNetworkBinding();
  const {
    settings: serverSettings,
    isLoading: settingsLoading,
    error: settingsError,
    updateSettings: updateServerSettings,
    updateSetting: updateServerSetting,
  } = useServerSettings();

  const approvalAuditLogEnabled =
    serverSettings?.approvalAuditLogEnabled ?? false;
  const supportsAgentServerAccess = serverHasCapability(
    versionInfo,
    AGENT_SERVER_ACCESS_CAPABILITY,
  );
  const supportsAgentApi = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.agentApiBootstrap,
  );

  const supportsAgentApiManagement = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.agentApiManagement,
  );
  // An older server can exit on a failed rebind, and a Remote Access client
  // could not reach it again; its listeners stay read-only from here.
  const canChangeListeners =
    !remoteConnection ||
    serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.connectionSafeSettings,
    );
  // Network binding form state
  const [localhostPort, setLocalhostPort] = useState<string>("");
  const [networkEnabled, setNetworkEnabled] = useState(false);
  const [selectedInterface, setSelectedInterface] = useState<string>("");
  const [customIp, setCustomIp] = useState("");

  // Password changes have their own explicit action, independent of listeners.
  const [requirePassword, setRequirePassword] = useState(false);
  const [authPassword, setAuthPassword] = useState("");
  const [authPasswordConfirm, setAuthPasswordConfirm] = useState("");

  // Allowed hosts form state
  const [allowAllHostsToggle, setAllowAllHostsToggle] = useState(false);
  const [allowedHostsText, setAllowedHostsText] = useState("");

  // File access form state + read-only server info (env-pin + hint paths)
  const [fileAccess, setFileAccess] = useState<FileAccessForm>(
    settingsToFileAccessForm(DEFAULT_FILE_ACCESS),
  );
  const [fileAccessInfo, setFileAccessInfo] = useState<FileAccessInfo | null>(
    null,
  );
  const [fileAccessError, setFileAccessError] = useState<string | null>(null);
  const [fileAccessSaving, setFileAccessSaving] = useState(false);
  const fileAccessBaselineRef = useRef<FileAccessSettings | null>(null);
  const fileAccessSavedRef = useRef<FileAccessSettings | null>(null);
  const fileAccessSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const fileAccessSaveSequenceRef = useRef(0);

  // Form state
  const [formError, setFormError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [portError, setPortError] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [passwordApplying, setPasswordApplying] = useState(false);
  const [localhostSaving, setLocalhostSaving] = useState(false);
  const [localhostError, setLocalhostError] = useState<string | null>(null);

  const connectionApplying = isApplying || applying;

  // Fetch read-only file-access info (env-pin state + resolved hint paths).
  // Supported by both direct/cookie clients and relayed SecureConnection fetches.
  useEffect(() => {
    if (!auth && !remoteConnection) return;
    let cancelled = false;
    api
      .getFileAccessInfo()
      .then((info) => {
        if (!cancelled) setFileAccessInfo(info);
      })
      .catch(() => {
        /* remote/unsupported — leave defaults */
      });
    return () => {
      cancelled = true;
    };
  }, [auth, remoteConnection]);

  // Initialize form from binding, auth, and settings state when it loads. A
  // server whose listeners cannot be read still offers its other settings.
  const [formInitialized, setFormInitialized] = useState(false);
  useEffect(() => {
    if (
      bindingLoading ||
      !localAuth.ready ||
      !serverSettings ||
      formInitialized
    ) {
      return;
    }

    if (binding) {
      setLocalhostPort(String(binding.localhost.port));
      setNetworkEnabled(binding.network.enabled);
      setSelectedInterface(binding.network.host ?? "");
    }
    setRequirePassword(localAuth.authEnabled);
    // Initialize allowed hosts from server settings
    const ah = serverSettings.allowedHosts;
    if (ah === "*") {
      setAllowAllHostsToggle(true);
      setAllowedHostsText("");
    } else {
      setAllowAllHostsToggle(false);
      setAllowedHostsText(ah ?? "");
    }
    const loadedFileAccess = cloneFileAccessSettings(
      serverSettings.fileAccess ?? DEFAULT_FILE_ACCESS,
    );
    fileAccessBaselineRef.current ??= loadedFileAccess;
    fileAccessSavedRef.current = loadedFileAccess;
    setFileAccess(settingsToFileAccessForm(loadedFileAccess));
    setFormInitialized(true);
  }, [
    binding,
    bindingLoading,
    formInitialized,
    localAuth.authEnabled,
    localAuth.ready,
    serverSettings,
  ]);

  // When the listeners change after the form loaded (this apply or another
  // client's), follow them in every field the user has not edited.
  const shownBindingRef = useRef(binding);
  useEffect(() => {
    const previous = shownBindingRef.current;
    shownBindingRef.current = binding;
    if (!formInitialized || !binding || previous === binding) return;
    const follow = <T,>(value: T, before: T | undefined, after: T) =>
      previous === null || value === before ? after : value;
    setLocalhostPort((value) =>
      follow(
        value,
        previous ? String(previous.localhost.port) : undefined,
        String(binding.localhost.port),
      ),
    );
    setNetworkEnabled((value) =>
      follow(value, previous?.network.enabled, binding.network.enabled),
    );
    setSelectedInterface((value) =>
      follow(
        value,
        previous ? (previous.network.host ?? "") : undefined,
        binding.network.host ?? "",
      ),
    );
  }, [binding, formInitialized]);

  const shownHostsRef = useRef(serverSettings?.allowedHosts);
  useEffect(() => {
    const previous = shownHostsRef.current;
    const current = serverSettings?.allowedHosts;
    shownHostsRef.current = current;
    if (!formInitialized || current === previous) return;
    setAllowAllHostsToggle((value) =>
      value === (previous === "*") ? current === "*" : value,
    );
    setAllowedHostsText((value) =>
      value === (previous === "*" ? "" : (previous ?? ""))
        ? current === "*"
          ? ""
          : (current ?? "")
        : value,
    );
  }, [formInitialized, serverSettings?.allowedHosts]);

  useEffect(() => {
    if (!serverSettings) return;
    fileAccessSavedRef.current = cloneFileAccessSettings(
      serverSettings.fileAccess ?? DEFAULT_FILE_ACCESS,
    );
  }, [serverSettings]);

  const allowedHostsValue = allowAllHostsToggle ? "*" : allowedHostsText.trim();

  // Derive pending changes from the same effective values that Apply sends.
  // Hidden or command-line-owned listener fields cannot create phantom edits.
  const effectiveInterface =
    selectedInterface === "custom" ? customIp.trim() : selectedInterface;
  const listenerChanges =
    binding && canChangeListeners
      ? listenerDraftChanges(binding, {
          localhostPort,
          networkEnabled,
          effectiveInterface,
        })
      : null;
  const allowedHostsChanged =
    !!serverSettings &&
    allowedHostsValue !== (serverSettings.allowedHosts ?? "");
  const connectionChanges = [
    listenerChanges?.port && t("localAccessListeningPortTitle"),
    listenerChanges?.network && t("localAccessNetworkTitle"),
    listenerChanges?.interface && t("localAccessInterfaceTitle"),
    allowedHostsChanged && t("localAccessAllowedHostsTitle"),
  ]
    .filter(Boolean)
    .join(", ");
  const connectionChanged = !!connectionChanges;
  const passwordChanged =
    localAuth.canManage &&
    !localAuth.authDisabledByEnv &&
    (requirePassword !== localAuth.authEnabled ||
      authPassword.length > 0 ||
      authPasswordConfirm.length > 0);

  const saveFileAccess = useCallback(
    (nextForm: FileAccessForm): Promise<void> => {
      if (!serverSettings || fileAccessInfo?.envPinned) {
        return Promise.resolve();
      }

      const nextSettings = fileAccessFormToSettings(nextForm);
      const sequence = ++fileAccessSaveSequenceRef.current;
      setFileAccessError(null);
      setFileAccessSaving(true);

      const pending = fileAccessSaveChainRef.current
        .catch(() => undefined)
        .then(async () => {
          if (
            fileAccessSavedRef.current &&
            fileAccessEquals(fileAccessSavedRef.current, nextSettings)
          ) {
            return;
          }
          await updateServerSettings({ fileAccess: nextSettings });
          fileAccessSavedRef.current = cloneFileAccessSettings(nextSettings);
        })
        .catch((err) => {
          setFileAccessError(
            err instanceof Error
              ? err.message
              : t("localAccessErrorApplyFailed"),
          );
        })
        .finally(() => {
          if (fileAccessSaveSequenceRef.current === sequence) {
            setFileAccessSaving(false);
          }
        });

      fileAccessSaveChainRef.current = pending;
      return pending;
    },
    [fileAccessInfo?.envPinned, serverSettings, t, updateServerSettings],
  );

  const patchAndSaveFileAccess = (patch: Partial<FileAccessForm>) => {
    const next = { ...fileAccess, ...patch };
    setFileAccess(next);
    void saveFileAccess(next);
  };

  const serverFileAccess = serverSettings
    ? (serverSettings.fileAccess ?? DEFAULT_FILE_ACCESS)
    : null;
  const draftFileAccess = fileAccessFormToSettings(fileAccess);
  const baselineFileAccess = fileAccessBaselineRef.current;
  const fileAccessDraftChanged =
    serverFileAccess !== null &&
    !fileAccessEquals(draftFileAccess, serverFileAccess);
  const fileAccessBaselineChanged =
    serverFileAccess !== null &&
    baselineFileAccess !== null &&
    !fileAccessEquals(serverFileAccess, baselineFileAccess);
  const customFoldersChanged =
    serverFileAccess !== null &&
    customFoldersDiffer(draftFileAccess, serverFileAccess);

  // Discard only this form's unapplied connection edits. Never reverse a
  // successful rebind or touch independently saved settings/password drafts.
  const resetConnectionFromServer = useCallback(() => {
    if (binding) {
      setLocalhostPort(String(binding.localhost.port));
      setNetworkEnabled(binding.network.enabled);
      setSelectedInterface(binding.network.host ?? "");
    }
    setCustomIp("");
    setAllowAllHostsToggle(serverSettings?.allowedHosts === "*");
    setAllowedHostsText(
      serverSettings?.allowedHosts === "*"
        ? ""
        : (serverSettings?.allowedHosts ?? ""),
    );
    setFormError(null);
    setPortError(false);
  }, [binding, serverSettings?.allowedHosts]);

  const resetPasswordFromServer = useCallback(() => {
    setRequirePassword(localAuth.authEnabled);
    setAuthPassword("");
    setAuthPasswordConfirm("");
    setPasswordError(null);
  }, [localAuth.authEnabled]);

  const undoLocalAccessChanges = useCallback(async () => {
    await fileAccessSaveChainRef.current;
    const baseline = fileAccessBaselineRef.current;
    setFileAccessError(null);
    if (
      baseline &&
      !fileAccessInfo?.envPinned &&
      (fileAccessDraftChanged || fileAccessBaselineChanged)
    ) {
      const baselineForm = settingsToFileAccessForm(baseline);
      setFileAccess(baselineForm);
      await saveFileAccess(baselineForm);
    }
    resetConnectionFromServer();
    resetPasswordFromServer();
  }, [
    fileAccessBaselineChanged,
    fileAccessDraftChanged,
    fileAccessInfo?.envPinned,
    resetConnectionFromServer,
    resetPasswordFromServer,
    saveFileAccess,
  ]);
  useSettingsUndo(
    connectionChanged ||
      passwordChanged ||
      fileAccessDraftChanged ||
      fileAccessBaselineChanged,
    undoLocalAccessChanges,
  );

  // Only the password form may apply the staged password choice.
  const passwordAction = localAuth.canManage
    ? stagedPasswordAction(localAuth.authEnabled, requirePassword, authPassword)
    : null;
  const passwordChoiceError = (): string | null => {
    if (passwordAction !== "enable" && passwordAction !== "change") return null;
    if (authPassword.length < LOCAL_PASSWORD_MIN_LENGTH) {
      return t("localAccessErrorPasswordLength");
    }
    if (authPassword !== authPasswordConfirm) {
      return t("localAccessErrorPasswordMismatch");
    }
    return null;
  };
  const handleApplyPasswordChoice = async () => {
    setPasswordError(null);
    const error = passwordChoiceError();
    if (error) {
      setPasswordError(error);
      return;
    }
    if (passwordApplying || isApplying || applying || !passwordChanged) return;
    setPasswordApplying(true);
    try {
      if (passwordAction === "enable") await localAuth.enableAuth(authPassword);
      else if (passwordAction === "change")
        await localAuth.changePassword(authPassword);
      else if (passwordAction === "disable") await localAuth.disableAuth();
      setAuthPassword("");
      setAuthPasswordConfirm("");
    } catch (err) {
      setPasswordError(
        err instanceof Error ? err.message : t("localAccessErrorApplyFailed"),
      );
    } finally {
      setPasswordApplying(false);
    }
  };

  const handleApplyChanges = async () => {
    if (!connectionChanged || isApplying || applying || passwordApplying)
      return;
    setFormError(null);
    setPortError(false);

    // Validate port
    const portNum = Number(localhostPort);
    if (
      binding &&
      canChangeListeners &&
      !binding.localhost.overriddenByCli &&
      (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)
    ) {
      setPortError(true);
      return;
    }

    setIsApplying(true);
    // Listening and allowed-host changes can disconnect this client; one
    // confirmation covers both requests of this apply. The listener change
    // goes last: it can move this page's own server, so nothing is sent after
    // it, and declining it leaves only that change pending.
    const impactScope = { confirmed: false };
    try {
      if (allowedHostsValue !== (serverSettings?.allowedHosts ?? "")) {
        await confirmImpact(
          (confirmedConnectionImpact) =>
            updateServerSettings(
              { allowedHosts: allowedHostsValue },
              { confirmedConnectionImpact },
            ),
          { mayDisconnect: true, scope: impactScope },
        );
      }

      // Send only edited fields, and none that the command line overrides.
      const bindingUpdate: Parameters<typeof updateBinding>[0] = {};
      if (
        binding &&
        !binding.localhost.overriddenByCli &&
        portNum !== binding.localhost.port
      ) {
        bindingUpdate.localhostPort = portNum;
      }
      if (
        binding &&
        !binding.network.overriddenByCli &&
        (networkEnabled !== binding.network.enabled ||
          (networkEnabled &&
            effectiveInterface !== (binding.network.host ?? "")))
      ) {
        bindingUpdate.network = {
          enabled: networkEnabled,
          host: networkEnabled ? effectiveInterface : undefined,
        };
      }
      const result =
        canChangeListeners && Object.keys(bindingUpdate).length > 0
          ? await confirmImpact(
              (confirmed) => updateBinding(bindingUpdate, confirmed),
              { mayDisconnect: true, scope: impactScope },
            )
          : {};

      // A tunneled (Remote Access) request never gets a redirect.
      if (result.redirectUrl && !remoteConnection) {
        // Server changed port, redirect to new URL preserving current path
        const newUrl = new URL(result.redirectUrl);
        newUrl.pathname = window.location.pathname;
        newUrl.search = window.location.search;
        window.location.href = newUrl.toString();
      }
    } catch (err) {
      if (!isConnectionImpactDeclined(err)) {
        setFormError(
          err instanceof Error ? err.message : t("localAccessErrorApplyFailed"),
        );
      }
    } finally {
      setIsApplying(false);
    }
  };

  // Show loading state until data is ready
  const isLoading =
    serverInfoLoading ||
    bindingLoading ||
    settingsLoading ||
    !localAuth.ready ||
    !formInitialized;

  if (isLoading) {
    return (
      <SettingsSection description={settingsError ?? t("localAccessLoading")} />
    );
  }

  return (
    <SettingsSection description={t("localAccessDescription")}>
      {/* Current status */}
      <HideInSettingsSearch>
        <LocalAccessStatus
          serverInfo={serverInfo}
          binding={binding}
          authEnabled={localAuth.authEnabled}
        />
      </HideInSettingsSearch>

      <SettingsSection
        shared
        title={t("localAccessConnectionTitle")}
        description={t("localAccessConnectionDescription")}
        keywords={[
          t("localAccessListeningPortTitle"),
          t("localAccessNetworkTitle"),
          t("localAccessInterfaceTitle"),
          t("localAccessCustomIpTitle"),
          t("localAccessAllowAllHostsTitle"),
          t("localAccessAllowedHostsTitle"),
        ]}
        doc="topics/connection-safe-settings.md"
        className={styles.connectionSection}
        onSubmit={(e) => {
          e.preventDefault();
          void handleApplyChanges();
        }}
      >
        <fieldset
          className={`${rowsStyles.group} ${styles.connectionFields}`}
          disabled={connectionApplying}
        >
          {binding && (
            <LocalAccessListenerFields
              binding={binding}
              canChange={canChangeListeners}
              applying={connectionApplying}
              localhostPort={localhostPort}
              portError={portError}
              networkEnabled={networkEnabled}
              selectedInterface={selectedInterface}
              customIp={customIp}
              onPortChange={(port) => {
                setLocalhostPort(port);
                setPortError(false);
              }}
              onNetworkEnabledChange={setNetworkEnabled}
              onInterfaceChange={setSelectedInterface}
              onCustomIpChange={setCustomIp}
            />
          )}

          {/* Allowed Hosts — applies even on localhost (reverse proxy may use different hostname) */}
          <SettingsItem
            label={t("localAccessAllowAllHostsTitle")}
            description={t("localAccessAllowAllHostsDescription")}
          >
            <Switch
              aria-label={t("localAccessAllowAllHostsTitle")}
              checked={allowAllHostsToggle}
              disabled={connectionApplying}
              onCheckedChange={(checked) => {
                setAllowAllHostsToggle(checked);
              }}
            />
          </SettingsItem>
          {!allowAllHostsToggle && (
            <SettingsItem
              label={t("localAccessAllowedHostsTitle")}
              description={t("localAccessAllowedHostsDescription")}
              className={rowsStyles.itemInlineField}
            >
              <TextInput
                className={styles.inlineField}
                placeholder={t("localAccessAllowedHostsPlaceholder")}
                aria-label={t("localAccessAllowedHostsTitle")}
                value={allowedHostsText}
                disabled={connectionApplying}
                onChange={(e) => {
                  setAllowedHostsText(e.target.value);
                }}
              />
            </SettingsItem>
          )}
          <HideInSettingsSearch>
            <p>{t("localAccessAllowedHostsHint")}</p>
          </HideInSettingsSearch>
        </fieldset>
        {(connectionChanged || connectionApplying) && (
          <div className={styles.connectionActions}>
            <p role="status">
              {t("localAccessConnectionPending", {
                settings: connectionChanges,
              })}
            </p>
            {formError && <Banner tone="error">{formError}</Banner>}
            <div className={styles.actionButtons}>
              <Button
                disabled={connectionApplying}
                onClick={resetConnectionFromServer}
              >
                {t("localAccessDiscard")}
              </Button>
              <Button
                variant="primary"
                type="submit"
                busy={connectionApplying}
                disabled={passwordApplying}
              >
                {connectionApplying
                  ? t("localAccessApplying")
                  : t("localAccessConnectionApply")}
              </Button>
            </div>
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        shared
        title={t("localAccessAuthenticationTitle")}
        description={t("localAccessAuthenticationDescription")}
        keywords={[
          t("localAccessRequirePasswordTitle"),
          t("localAccessPasswordTitle"),
          t("localAccessPasswordNewTitle"),
          t("localAccessConfirmPasswordTitle"),
        ]}
        onSubmit={(event) => {
          event.preventDefault();
          void handleApplyPasswordChoice();
        }}
      >
        <div className={rowsStyles.group} data-settings-group>
          {/* Require Password toggle */}
          {!localAuth.authDisabledByEnv && (
            <SettingsItem
              label={t("localAccessRequirePasswordTitle")}
              description={
                localAuth.canManage
                  ? t("localAccessRequirePasswordDescription")
                  : t("localAccessPasswordRemoteUpdateRequired")
              }
              doc="site/src/content/docs/local-access.md"
            >
              <Switch
                aria-label={t("localAccessRequirePasswordTitle")}
                checked={requirePassword}
                disabled={!localAuth.canManage || passwordApplying}
                onCheckedChange={(checked) => {
                  setRequirePassword(checked);
                }}
              />
            </SettingsItem>
          )}

          {/* The password choice, nested under the toggle that gates it and
            applied from its own button beside the fields. */}
          {localAuth.canManage &&
            !localAuth.authDisabledByEnv &&
            (requirePassword || localAuth.authEnabled) && (
              <LocalAccessPasswordBlock
                authEnabled={localAuth.authEnabled}
                required={requirePassword}
                password={authPassword}
                confirm={authPasswordConfirm}
                action={passwordAction}
                changed={passwordChanged}
                applying={passwordApplying}
                submitBlocked={
                  connectionApplying ||
                  (passwordAction !== "disable" &&
                    passwordChoiceError() !== null)
                }
                error={passwordError}
                onPasswordChange={(password) => {
                  setAuthPassword(password);
                  setPasswordError(null);
                }}
                onConfirmChange={(confirm) => {
                  setAuthPasswordConfirm(confirm);
                  setPasswordError(null);
                }}
                onDiscard={resetPasswordFromServer}
              />
            )}

          {/* Allow Localhost Access - shown in desktop mode when password auth is off */}
          {localAuth.hasDesktopToken &&
            !requirePassword &&
            !localAuth.authDisabledByEnv && (
              <SettingsItem
                label={t("localAccessLocalhostOpenTitle")}
                description={t("localAccessLocalhostOpenDescription")}
                doc="site/src/content/docs/local-access.md#desktop-app-allow-localhost-access"
                after={
                  localhostError && (
                    <Banner tone="error">{localhostError}</Banner>
                  )
                }
              >
                <Switch
                  aria-label={t("localAccessLocalhostOpenTitle")}
                  checked={localAuth.localhostOpen}
                  disabled={!localAuth.canManage || localhostSaving}
                  onCheckedChange={async (checked) => {
                    setLocalhostError(null);
                    setLocalhostSaving(true);
                    try {
                      await localAuth.setLocalhostOpen(checked);
                    } catch (error) {
                      setLocalhostError(
                        error instanceof Error
                          ? error.message
                          : t("localAccessErrorApplyFailed"),
                      );
                    } finally {
                      setLocalhostSaving(false);
                    }
                  }}
                />
              </SettingsItem>
            )}

          {localAuth.authDisabledByEnv && (
            <HideInSettingsSearch>
              <Banner tone="warning" role="none">
                {t("localAccessAuthDisabled")}
              </Banner>
            </HideInSettingsSearch>
          )}
        </div>
      </SettingsSection>

      <div className={rowsStyles.group} data-settings-group>
        <FileAccessSettingsItem
          form={fileAccess}
          info={fileAccessInfo}
          customChanged={customFoldersChanged}
          saving={fileAccessSaving}
          error={fileAccessError}
          wholeDiskWarningId={wholeDiskWarningId}
          onPatch={patchAndSaveFileAccess}
          onCustomTextChange={(customText) =>
            setFileAccess((previous) => ({ ...previous, customText }))
          }
          onSaveCustom={() => void saveFileAccess(fileAccess)}
        />
      </div>

      {(supportsAgentApi ||
        supportsAgentApiManagement ||
        (supportsAgentServerAccess && localAuth.authEnabled)) && (
        <SettingsSection
          shared
          title={t("localAccessAgentAccessTitle")}
          description={t("localAccessImmediateDescription")}
        >
          <div className={rowsStyles.group} data-settings-group>
            {supportsAgentServerAccess && localAuth.authEnabled && (
              <AgentServerAccessSetting
                serverSettings={serverSettings}
                updateServerSetting={updateServerSetting}
              />
            )}

            <AgentApiSettings
              showApi={supportsAgentApi}
              showCommandGuide={serverHasCapability(
                versionInfo,
                SERVER_CAPABILITIES.agentApiCommandGuide,
              )}
              showManagement={supportsAgentApiManagement}
              showModelNames={serverHasCapability(
                versionInfo,
                SERVER_CAPABILITIES.projectBoss,
              )}
              serverSettings={serverSettings}
              updateServerSetting={updateServerSetting}
            />

            <AgentSessionMcpSetting
              serverSettings={serverSettings}
              updateServerSetting={updateServerSetting}
            />
          </div>
        </SettingsSection>
      )}

      <div className={rowsStyles.group} data-settings-group>
        <ApprovalAuditSetting
          enabled={approvalAuditLogEnabled}
          serverSettings={serverSettings}
          updateServerSetting={updateServerSetting}
        />
      </div>

      <LocalAccessLogout auth={auth} remoteConnection={remoteConnection} />
    </SettingsSection>
  );
}
