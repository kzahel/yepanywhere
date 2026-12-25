import { Switch } from "../../components/ui/Switch";
import type { useServerSettings } from "../../hooks/useServerSettings";
import { useI18n } from "../../i18n";
import { agentApiBootstrapInstructions } from "@yep-anywhere/shared";
import { LaunchModelNamesSetting } from "./LaunchModelNamesSetting";
import styles from "./LocalAccessSettings.module.css";
import { SettingsItem } from "./SettingsItem";

type ServerSettingsAccess = ReturnType<typeof useServerSettings>;

interface Props {
  serverSettings: ServerSettingsAccess["settings"];
  updateServerSetting: ServerSettingsAccess["updateSetting"];
}

export function ApprovalAuditSetting({
  enabled: approvalAuditLogEnabled,
  serverSettings,
  updateServerSetting,
}: Props & { enabled: boolean }) {
  const { t } = useI18n();
  return (
    <SettingsItem
      shared
      label={t("localAccessApprovalAuditTitle")}
      description={t("localAccessApprovalAuditDescription")}
    >
      <Switch
        checked={approvalAuditLogEnabled}
        disabled={!serverSettings}
        onCheckedChange={(checked) =>
          updateServerSetting("approvalAuditLogEnabled", checked)
        }
        aria-label={t("localAccessApprovalAuditTitle")}
      />
    </SettingsItem>
  );
}

/** Shared by direct and remote (SRP) clients: either transport may write. */
export function AgentApiSettings({
  showApi,
  showManagement,
  showModelNames,
  serverSettings,
  updateServerSetting,
}: Props & {
  showApi: boolean;
  showManagement: boolean;
  showModelNames: boolean;
}) {
  const { t } = useI18n();
  return (
    <>
      {showApi && (
        <SettingsItem
          shared
          label={t("localAccessAgentApiTitle")}
          description={t("localAccessAgentApiDescription")}
          doc="topics/http-api-v0.md#local-agent-bootstrap"
          after={
            <details className={styles.agentApiPreview}>
              <summary>{t("localAccessAgentApiPreview")}</summary>
              <p>{t("localAccessAgentApiUnix")}</p>
              <pre>{agentApiBootstrapInstructions(false)}</pre>
              <p>{t("localAccessAgentApiWindows")}</p>
              <pre>{agentApiBootstrapInstructions(true)}</pre>
            </details>
          }
        >
          <Switch
            checked={serverSettings?.agentApiEnabled ?? false}
            disabled={!serverSettings}
            onCheckedChange={(checked) =>
              updateServerSetting("agentApiEnabled", checked)
            }
            aria-label={t("localAccessAgentApiTitle")}
          />
        </SettingsItem>
      )}

      {showManagement && (
        <SettingsItem
          shared
          label={t("localAccessAgentApiManagementTitle")}
          description={t("localAccessAgentApiManagementDescription")}
          doc="topics/http-api-v0.md#session-command-authority"
        >
          <Switch
            checked={serverSettings?.agentApiManagementEnabled ?? false}
            disabled={!serverSettings}
            onCheckedChange={(checked) =>
              updateServerSetting("agentApiManagementEnabled", checked)
            }
            aria-label={t("localAccessAgentApiManagementTitle")}
          />
        </SettingsItem>
      )}

      {showModelNames && serverSettings?.agentApiManagementEnabled && (
        <LaunchModelNamesSetting
          names={serverSettings.launchModelNames}
          updateServerSetting={updateServerSetting}
        />
      )}
    </>
  );
}

/**
 * Only meaningful once local requests need a password: without one, any local
 * process can already call the API.
 */
export function AgentServerAccessSetting({
  serverSettings,
  updateServerSetting,
}: Props) {
  const { t } = useI18n();
  return (
    <SettingsItem
      shared
      label={t("localAccessAgentServerAccessTitle")}
      description={t("localAccessAgentServerAccessDescription")}
      doc="topics/agent-session-access.md#operator-api-token"
    >
      <Switch
        checked={serverSettings?.agentServerAccessEnabled ?? false}
        disabled={!serverSettings}
        onCheckedChange={(checked) =>
          updateServerSetting("agentServerAccessEnabled", checked)
        }
        aria-label={t("localAccessAgentServerAccessTitle")}
      />
    </SettingsItem>
  );
}
