import * as fs from "node:fs";
import * as path from "node:path";
import type { Logger } from "pino";

export type RelaySecurityAlertReason =
  | "unauthenticated_connection_cap"
  | "mux_rate_limited"
  | "mux_circuit_limit"
  | "unknown_username_probe";

export interface RelaySecurityAlertConfig {
  /** Enable threshold-triggered security alerts (default: true). */
  enabled: boolean;
  /** Directory for short-lived daily JSONL security alert logs. */
  dir: string;
  /** Days to retain daily alert files before pruning (default: 14). */
  retentionDays: number;
  /** Unknown-username failures per IP within the window to trigger a probe alert (default: 10). */
  unknownUsernameThreshold: number;
  /** Sliding window for probe detection in ms (default: 60_000). */
  windowMs: number;
  /** Minimum interval between duplicate alerts for the same (reason, clientIp) in ms (default: 60_000). */
  cooldownMs: number;
  /** Optional webhook URL to POST JSON alerts for immediate operator notification. */
  webhookUrl: string | null;
}

export interface RelaySecurityAlertRecord {
  timestamp: string;
  reason: RelaySecurityAlertReason;
  clientIp: string;
  username?: string;
  count?: number;
  detail?: string;
}

export interface RelaySecurityAlertInput {
  reason: RelaySecurityAlertReason;
  clientIp: string;
  username?: string;
  count?: number;
  detail?: string;
}

export interface RelaySecurityAlertSink {
  emit(alert: RelaySecurityAlertInput): void;
  recordUnknownUsername(clientIp: string, username?: string): void;
  close(): Promise<void>;
}

export const DEFAULT_SECURITY_ALERT_RETENTION_DAYS = 14;
export const DEFAULT_SECURITY_ALERT_UNKNOWN_USERNAME_THRESHOLD = 10;
export const DEFAULT_SECURITY_ALERT_WINDOW_MS = 60_000;
export const DEFAULT_SECURITY_ALERT_COOLDOWN_MS = 60_000;

const MAX_TRACKED_KEYS = 4096;
const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.ndjson$/;

function getUtcDate(ts: Date): string {
  return ts.toISOString().slice(0, 10);
}

function setBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

class FileRelaySecurityAlertService implements RelaySecurityAlertSink {
  private currentDate = "";
  private stream: fs.WriteStream | null = null;
  /** Bounded by window pruning + MAX_TRACKED_KEYS FIFO eviction. */
  private readonly unknownUsernameAttempts = new Map<string, number[]>();
  /** Bounded by cooldown pruning + MAX_TRACKED_KEYS FIFO eviction. */
  private readonly lastAlertByKey = new Map<string, number>();

  constructor(
    private readonly config: RelaySecurityAlertConfig,
    private readonly logger: Logger,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    this.pruneExpiredFiles(new Date(this.nowFn()));
  }

  emit(alert: RelaySecurityAlertInput): void {
    const nowMs = this.nowFn();
    const dedupKey = `${alert.reason}\0${alert.clientIp}`;
    const last = this.lastAlertByKey.get(dedupKey);
    if (last !== undefined && nowMs - last < this.config.cooldownMs) {
      return;
    }
    this.pruneCooldowns(nowMs);
    setBounded(this.lastAlertByKey, dedupKey, nowMs, MAX_TRACKED_KEYS);

    const now = new Date(nowMs);
    const record: RelaySecurityAlertRecord = {
      timestamp: now.toISOString(),
      reason: alert.reason,
      clientIp: alert.clientIp,
      ...(alert.username ? { username: alert.username } : {}),
      ...(alert.count !== undefined ? { count: alert.count } : {}),
      ...(alert.detail ? { detail: alert.detail } : {}),
    };

    this.logger.warn(
      { securityAlert: true, ...record },
      `Relay security alert: ${alert.reason}`,
    );

    this.writeRecord(now, record);
    this.sendWebhook(record);
  }

  recordUnknownUsername(clientIp: string, username?: string): void {
    if (this.config.unknownUsernameThreshold <= 0) {
      return;
    }
    const nowMs = this.nowFn();
    const cutoff = nowMs - this.config.windowMs;
    const prev = this.unknownUsernameAttempts.get(clientIp) ?? [];
    const recent = prev.filter((ts) => ts >= cutoff);
    recent.push(nowMs);
    setBounded(
      this.unknownUsernameAttempts,
      clientIp,
      recent,
      MAX_TRACKED_KEYS,
    );

    if (recent.length >= this.config.unknownUsernameThreshold) {
      this.emit({
        reason: "unknown_username_probe",
        clientIp,
        username,
        count: recent.length,
        detail: `${recent.length} unknown_username attempts within ${Math.round(this.config.windowMs / 1000)}s`,
      });
    }
  }

  async close(): Promise<void> {
    if (!this.stream) {
      return;
    }
    const stream = this.stream;
    this.stream = null;
    await new Promise<void>((resolve) => {
      stream.end(() => resolve());
    });
  }

  private writeRecord(now: Date, record: RelaySecurityAlertRecord): void {
    try {
      const stream = this.getStream(now);
      stream.write(`${JSON.stringify(record)}\n`);
    } catch (error) {
      this.logger.error({ error }, "Failed to write relay security alert");
    }
  }

  private getStream(now: Date): fs.WriteStream {
    const date = getUtcDate(now);
    if (this.stream && this.currentDate === date) {
      return this.stream;
    }

    this.stream?.end();
    this.currentDate = date;
    fs.mkdirSync(this.config.dir, { recursive: true });
    this.pruneExpiredFiles(now);
    const filePath = path.join(this.config.dir, `${date}.ndjson`);
    this.stream = fs.createWriteStream(filePath, { flags: "a" });
    this.stream.on("error", (error) => {
      this.logger.error({ error }, "Relay security alert stream error");
    });
    return this.stream;
  }

  private pruneExpiredFiles(now: Date): void {
    if (this.config.retentionDays <= 0) {
      return;
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(this.config.dir);
    } catch {
      return;
    }
    const cutoffMs =
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) -
      this.config.retentionDays * 24 * 60 * 60 * 1000;

    for (const entry of entries) {
      const match = DATE_FILE_RE.exec(entry);
      if (!match?.[1]) continue;
      const fileDayMs = Date.parse(`${match[1]}T00:00:00.000Z`);
      if (Number.isNaN(fileDayMs) || fileDayMs >= cutoffMs) continue;
      try {
        fs.unlinkSync(path.join(this.config.dir, entry));
      } catch {
        // Ignore concurrent deletion or permission errors.
      }
    }
  }

  private pruneCooldowns(nowMs: number): void {
    const cutoff = nowMs - this.config.cooldownMs;
    for (const [key, ts] of this.lastAlertByKey) {
      if (ts < cutoff) {
        this.lastAlertByKey.delete(key);
      }
    }
  }

  private sendWebhook(record: RelaySecurityAlertRecord): void {
    const url = this.config.webhookUrl;
    if (!url) {
      return;
    }
    void fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(5_000),
    }).catch((error: unknown) => {
      this.logger.warn(
        { error },
        "Failed to deliver relay security alert webhook",
      );
    });
  }
}

class DisabledRelaySecurityAlertService implements RelaySecurityAlertSink {
  emit(): void {}
  recordUnknownUsername(): void {}
  async close(): Promise<void> {}
}

export function createRelaySecurityAlertService(
  config: RelaySecurityAlertConfig,
  logger: Logger,
  nowFn?: () => number,
): RelaySecurityAlertSink {
  if (!config.enabled) {
    return new DisabledRelaySecurityAlertService();
  }
  return new FileRelaySecurityAlertService(config, logger, nowFn);
}
