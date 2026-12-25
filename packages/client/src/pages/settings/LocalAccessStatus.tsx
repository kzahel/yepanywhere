import rowsStyles from "./SettingsRows.module.css";
import { Badge } from "../../components/ui/Badge";
import type { useNetworkBinding } from "../../hooks/useNetworkBinding";
import type { useServerInfo } from "../../hooks/useServerInfo";
import { useI18n } from "../../i18n";

type ServerInfo = ReturnType<typeof useServerInfo>["serverInfo"];
type NetworkBinding = ReturnType<typeof useNetworkBinding>["binding"];

/** The addresses the server answers on. */
function ListeningAddresses({
  serverInfo,
  network,
}: {
  serverInfo: NonNullable<ServerInfo>;
  network: NonNullable<NetworkBinding>["network"] | undefined;
}) {
  const { t } = useI18n();
  const networkHost = network?.host;
  const networkPort = network?.port ?? serverInfo.port;
  const isAllInterfaces = networkHost === "0.0.0.0" || networkHost === "::";
  const samePort = networkPort === serverInfo.port;

  // If bound to all interfaces on same port, just show that
  if (network?.enabled && isAllInterfaces && samePort) {
    return (
      <>
        {t("localAccessListeningOn")}{" "}
        <code>
          {networkHost}:{networkPort}
        </code>
      </>
    );
  }

  // Otherwise show localhost, and optionally network
  return (
    <>
      {t("localAccessListeningOn")}{" "}
      <code>
        {serverInfo.host}:{serverInfo.port}
      </code>
      {network?.enabled && networkHost && (
        <>
          {" "}
          {t("localAccessListeningAnd")}{" "}
          <code>
            {networkHost}:{networkPort}
          </code>
        </>
      )}
    </>
  );
}

/** Where the server listens now, and whether that is exposed. */
export function LocalAccessStatus({
  serverInfo,
  binding,
  authEnabled,
}: {
  serverInfo: ServerInfo;
  binding: NetworkBinding;
  authEnabled: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className={rowsStyles.group} data-settings-group>
      <div className={rowsStyles.item}>
        <div className={rowsStyles.itemInfo} data-settings-info>
          <strong>{t("localAccessStatusTitle")}</strong>
          <p>
            {serverInfo ? (
              <ListeningAddresses
                serverInfo={serverInfo}
                network={binding?.network}
              />
            ) : (
              t("localAccessUnableToFetch")
            )}
          </p>
        </div>
        {serverInfo?.localhostOnly && !binding?.network.enabled && (
          <Badge tone="success">{t("localAccessBadgeLocalOnly")}</Badge>
        )}
        {(serverInfo?.boundToAllInterfaces || binding?.network.enabled) &&
          !authEnabled && (
            <Badge tone="warning">{t("localAccessBadgeNetworkExposed")}</Badge>
          )}
      </div>
    </div>
  );
}
