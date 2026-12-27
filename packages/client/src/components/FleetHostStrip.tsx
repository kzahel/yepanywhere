import type { FleetHostStatus, FleetHostSummary } from "@yep-anywhere/shared";
import { useState } from "react";
import { refreshFleetPeer } from "../api/fleetInbox";
import { useI18n } from "../i18n";
import { fleetHostIcon, fleetHostName } from "../lib/fleetHostDisplay";
import {
  type FleetLiveCount,
  isFleetHostWarm,
} from "../lib/fleetInboxHierarchy";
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
  const { load1, nproc } = host.health ?? {};
  if (load1 === undefined || nproc === undefined) return null;
  const load = oneDecimal(load1);
  return (
    <span
      className={styles.telemetry}
      title={
        nproc === 1
          ? t("fleetHostLoadTooltipOne", { load })
          : t("fleetHostLoadTooltipMany", { load, nproc })
      }
      data-fleet-host-telemetry
    >
      {t("fleetHostLoad", { load, nproc })}
    </span>
  );
}

/**
 * The server's live Inbox rows: how many need attention, filled, or else how
 * many are active. The tooltip gives both.
 */
function LiveCountBadge({ needsAttention, active }: FleetLiveCount) {
  const { t } = useI18n();
  const parts = [];
  if (needsAttention === 1) parts.push(t("fleetHostAttentionOne"));
  else if (needsAttention > 1)
    parts.push(t("fleetHostAttentionMany", { count: needsAttention }));
  if (active > 0) parts.push(t("fleetHostActive", { count: active }));
  if (parts.length === 0) return null;
  const label = parts.join(" · ");
  return (
    <Badge
      shape="count"
      size="small"
      tone={needsAttention > 0 ? "accent" : "neutral"}
      emphasis={needsAttention > 0 ? "solid" : "soft"}
      role="img"
      aria-label={label}
      tooltip={label}
      data-testid={
        needsAttention > 0 ? "fleet-host-attention" : "fleet-host-active"
      }
    >
      {needsAttention || active}
    </Badge>
  );
}

function HostChip({
  host,
  liveCount,
  selected,
  onSelect,
}: {
  host: FleetHostSummary;
  liveCount: FleetLiveCount | undefined;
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
        {liveCount && <LiveCountBadge {...liveCount} />}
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
  /** Loaded live rows per server; a server without any is absent. */
  liveCounts: ReadonlyMap<string, FleetLiveCount>;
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
          liveCount={liveCounts.get(host.serverId)}
          selected={selected === host.serverId}
          onSelect={() => onSelect(host.serverId)}
        />
      ))}
    </ul>
  );
}
