import type { FleetHostStatus, FleetHostSummary } from "@yep-anywhere/shared";
import { useState } from "react";
import { refreshFleetPeer } from "../api/fleetInbox";
import { useI18n } from "../i18n";
import { fleetHostIcon, fleetHostName } from "../lib/fleetHostDisplay";
import { isFleetHostWarm } from "../lib/fleetInboxHierarchy";
import styles from "./FleetHostStrip.module.css";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { SelectableCard } from "./ui/SelectableCard";

const STATUS_LABELS = {
  connected: "fleetHostStatusConnected",
  connecting: "fleetHostStatusConnecting",
  reconnecting: "fleetHostStatusReconnecting",
  offline: "fleetHostStatusOffline",
  unsupported: "fleetHostStatusUnsupported",
  "auth-required": "fleetHostStatusAuthRequired",
} as const satisfies Record<FleetHostStatus, string>;

type DotState = "warm" | "retrying" | "down";

const DOT_CLASSES: Record<DotState, string | undefined> = {
  warm: styles.dotWarm,
  retrying: styles.dotRetrying,
  down: styles.dotDown,
};

function dotState(host: FleetHostSummary): DotState {
  if (isFleetHostWarm(host)) return "warm";
  return host.status === "connected" ||
    host.status === "connecting" ||
    host.status === "reconnecting"
    ? "retrying"
    : "down";
}

const oneDecimal = (value: number) => (Math.round(value * 10) / 10).toString();

function HostTelemetry({ host }: { host: FleetHostSummary }) {
  const { t } = useI18n();
  const { load1, nproc, memAvailGiB } = host.health ?? {};
  const parts = [];
  if (load1 !== undefined && nproc !== undefined)
    parts.push(t("fleetHostLoad", { load: oneDecimal(load1), nproc }));
  if (memAvailGiB !== undefined)
    parts.push(t("fleetHostMemory", { memory: Math.round(memAvailGiB) }));
  if (parts.length === 0) return null;
  return (
    <span
      className={styles.telemetry}
      title={
        parts.length === 2
          ? t("fleetHostTelemetryTooltip", {
              load: oneDecimal(load1 ?? 0),
              nproc: nproc ?? 0,
              memory: oneDecimal(memAvailGiB ?? 0),
            })
          : undefined
      }
      data-fleet-host-telemetry
    >
      {parts.join(" · ")}
    </span>
  );
}

function HostChip({
  host,
  liveCount,
  selected,
  onSelect,
}: {
  host: FleetHostSummary;
  liveCount: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const [retry, setRetry] = useState<{ busy: boolean; error?: string }>({
    busy: false,
  });
  const name = fleetHostName(host, t("fleetPeerFallback"));
  const warm = isFleetHostWarm(host);
  const state = dotState(host);
  // A connected host that still shows old rows is reading; say `cached`.
  const status =
    host.status === "connected" && host.stale
      ? t("fleetHostCached")
      : t(STATUS_LABELS[host.status]);
  const active = host.health?.activeSessions ?? liveCount;

  const handleRetry = async () => {
    setRetry({ busy: true });
    try {
      await refreshFleetPeer(host.serverId);
      setRetry({ busy: false });
    } catch (failure) {
      setRetry({
        busy: false,
        error: t("fleetHostRetryFailed", {
          host: name,
          message: failure instanceof Error ? failure.message : String(failure),
        }),
      });
    }
  };

  return (
    <li
      className={styles.host}
      data-fleet-host={host.serverId}
      data-fleet-host-status={host.status}
      data-fleet-host-stale={host.stale ? "true" : undefined}
    >
      <SelectableCard
        size="compact"
        variant={warm ? "default" : "quiet"}
        selected={selected}
        className={styles.chip}
        title={host.lastError && !warm ? host.lastError : undefined}
        onClick={onSelect}
        data-testid="fleet-host-chip"
      >
        <span className={styles.icon} aria-hidden="true">
          {fleetHostIcon(host)}
        </span>
        <span className={styles.name}>{name}</span>
        {active > 0 && (
          <Badge
            shape="count"
            size="small"
            tone="accent"
            role="img"
            aria-label={t("fleetHostLiveCount", { count: active })}
          >
            {active}
          </Badge>
        )}
        {warm && <HostTelemetry host={host} />}
        <span
          className={`${styles.dot} ${DOT_CLASSES[state] ?? ""}`}
          aria-hidden="true"
        />
        {/* A warm host's dot says enough; any other state is spelled out. */}
        <span className={warm ? styles.srOnly : styles.status}>{status}</span>
      </SelectableCard>
      {!warm && !host.local && (
        <Button
          size="small"
          variant="ghost"
          busy={retry.busy}
          aria-label={t("fleetHostRetryLabel", { host: name })}
          title={retry.error}
          onClick={() => void handleRetry()}
          data-testid="fleet-host-retry"
        >
          {t("fleetHostRetry")}
        </Button>
      )}
      {retry.error && (
        <span className={styles.srOnly} role="alert">
          {retry.error}
        </span>
      )}
    </li>
  );
}

/**
 * The fleet's servers as filter chips: which are warm, how busy each is, and
 * a retry for one that is not answering.
 */
export function FleetHostStrip({
  hosts,
  liveCounts,
  selected,
  onSelect,
}: {
  hosts: readonly FleetHostSummary[];
  /** Live rows per server, for a server that reports no session count. */
  liveCounts: ReadonlyMap<string, number>;
  /** The server filtered to; undefined shows every server. */
  selected: string | undefined;
  onSelect: (serverId: string | undefined) => void;
}) {
  const { t } = useI18n();
  return (
    <ul
      className={styles.strip}
      aria-label={t("fleetHostsLabel")}
      data-testid="fleet-host-strip"
    >
      <li className={styles.host}>
        <SelectableCard
          size="compact"
          selected={selected === undefined}
          className={styles.chip}
          onClick={() => onSelect(undefined)}
          data-testid="fleet-host-all"
        >
          <span className={styles.name}>{t("fleetHostAll")}</span>
        </SelectableCard>
      </li>
      {hosts.map((host) => (
        <HostChip
          key={host.serverId}
          host={host}
          liveCount={liveCounts.get(host.serverId) ?? 0}
          selected={selected === host.serverId}
          onSelect={() => onSelect(host.serverId)}
        />
      ))}
    </ul>
  );
}
