import rowsStyles from "./SettingsRows.module.css";
import { FilterDropdown } from "../../components/FilterDropdown";
import { Banner } from "../../components/ui/Banner";
import { TextInput } from "../../components/ui/Field";
import { Switch } from "../../components/ui/Switch";
import type { useNetworkBinding } from "../../hooks/useNetworkBinding";
import { useI18n } from "../../i18n";
import { SettingsItem } from "./SettingsItem";
import styles from "./LocalAccessSettings.module.css";

/** The port and network interface the server listens on, as staged edits. */
export function LocalAccessListenerFields({
  binding,
  canChange,
  applying,
  localhostPort,
  portError,
  networkEnabled,
  selectedInterface,
  customIp,
  onPortChange,
  onNetworkEnabledChange,
  onInterfaceChange,
  onCustomIpChange,
}: {
  binding: NonNullable<ReturnType<typeof useNetworkBinding>["binding"]>;
  /** False when this client could not reach the server after a failed rebind. */
  canChange: boolean;
  applying: boolean;
  localhostPort: string;
  portError: boolean;
  networkEnabled: boolean;
  /** An interface address, `custom`, or empty when none is chosen. */
  selectedInterface: string;
  customIp: string;
  onPortChange: (port: string) => void;
  onNetworkEnabledChange: (enabled: boolean) => void;
  onInterfaceChange: (address: string) => void;
  onCustomIpChange: (address: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <SettingsItem
        label={t("localAccessListeningPortTitle")}
        description={
          canChange
            ? t("localAccessListeningPortDescription")
            : t("localAccessListenersRemoteUpdateRequired")
        }
        after={
          portError && (
            <Banner id="local-access-port-error" tone="error">
              {t("localAccessErrorPortRange")}
            </Banner>
          )
        }
      >
        {binding.localhost.overriddenByCli ? (
          <span>
            {binding.localhost.port}{" "}
            <span className={rowsStyles.hint}>
              {t("localAccessSetViaPort")}
            </span>
          </span>
        ) : (
          <TextInput
            type="number"
            className={styles.port}
            disabled={!canChange || applying}
            invalid={portError}
            aria-describedby={portError ? "local-access-port-error" : undefined}
            value={localhostPort}
            onChange={(e) => onPortChange(e.target.value)}
            min={1}
            max={65535}
            autoComplete="off"
            aria-label={t("localAccessListeningPortTitle")}
          />
        )}
      </SettingsItem>

      <SettingsItem
        label={t("localAccessNetworkTitle")}
        description={t("localAccessNetworkDescription")}
      >
        {binding.network.overriddenByCli ? (
          <span>
            {binding.network.host}:{binding.network.port}{" "}
            <span className={rowsStyles.hint}>
              {t("localAccessSetViaHost")}
            </span>
          </span>
        ) : (
          <Switch
            aria-label={t("localAccessNetworkTitle")}
            checked={networkEnabled}
            disabled={!canChange || applying}
            onCheckedChange={onNetworkEnabledChange}
          />
        )}
      </SettingsItem>

      {networkEnabled && canChange && !binding.network.overriddenByCli && (
        <SettingsItem
          label={t("localAccessInterfaceTitle")}
          description={t("localAccessInterfaceDescription")}
        >
          <FilterDropdown
            label={t("localAccessInterfaceTitle")}
            placeholder={t("localAccessInterfacePlaceholder")}
            multiSelect={false}
            align="right"
            options={[
              ...binding.interfaces.map((iface) => ({
                value: iface.address,
                label: iface.displayName,
              })),
              {
                value: "0.0.0.0",
                label: t("localAccessInterfaceAll"),
              },
              { value: "custom", label: t("localAccessInterfaceCustom") },
            ]}
            selected={selectedInterface ? [selectedInterface] : []}
            onChange={(values) => onInterfaceChange(values[0] ?? "")}
          />
        </SettingsItem>
      )}

      {networkEnabled &&
        canChange &&
        !binding.network.overriddenByCli &&
        selectedInterface === "custom" && (
          <SettingsItem
            label={t("localAccessCustomIpTitle")}
            description={t("localAccessCustomIpDescription")}
            className={rowsStyles.itemInlineField}
          >
            <TextInput
              className={styles.inlineField}
              placeholder="192.168.1.100"
              aria-label={t("localAccessCustomIpTitle")}
              value={customIp}
              disabled={applying}
              onChange={(e) => onCustomIpChange(e.target.value)}
            />
          </SettingsItem>
        )}
    </>
  );
}
