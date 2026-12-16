import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { createRelaySecurityAlertService } from "../src/security-alerts.js";

describe("Relay security alerts", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes no files until an alert fires, then writes cooldown-deduped JSONL with clientIp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-security-alerts-"));
    tempDirs.push(dir);
    let now = Date.parse("2026-12-16T12:00:00.000Z");

    const alerts = createRelaySecurityAlertService(
      {
        enabled: true,
        dir,
        retentionDays: 14,
        unknownUsernameThreshold: 3,
        windowMs: 60_000,
        cooldownMs: 60_000,
        webhookUrl: null,
      },
      pino({ level: "silent" }),
      () => now,
    );

    expect(readdirSync(dir)).toEqual([]);

    alerts.emit({
      reason: "unauthenticated_connection_cap",
      clientIp: "203.0.113.10",
    });
    // Suppressed by cooldown for same (reason, clientIp)
    now += 10_000;
    alerts.emit({
      reason: "unauthenticated_connection_cap",
      clientIp: "203.0.113.10",
    });
    // Different reason still fires
    alerts.emit({
      reason: "mux_rate_limited",
      clientIp: "203.0.113.10",
      username: "alice",
    });
    // After cooldown expires, same reason fires again
    now += 60_000;
    alerts.emit({
      reason: "unauthenticated_connection_cap",
      clientIp: "203.0.113.10",
    });

    await alerts.close();

    const file = join(dir, "2026-12-16.ndjson");
    const records = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      reason: "unauthenticated_connection_cap",
      clientIp: "203.0.113.10",
    });
    expect(records[1]).toMatchObject({
      reason: "mux_rate_limited",
      clientIp: "203.0.113.10",
      username: "alice",
    });
    expect(records[2]).toMatchObject({
      reason: "unauthenticated_connection_cap",
      clientIp: "203.0.113.10",
    });
  });

  it("fires unknown_username_probe only when attempts reach threshold within window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-security-alerts-"));
    tempDirs.push(dir);
    let now = Date.parse("2026-12-16T12:00:00.000Z");

    const alerts = createRelaySecurityAlertService(
      {
        enabled: true,
        dir,
        retentionDays: 14,
        unknownUsernameThreshold: 3,
        windowMs: 60_000,
        cooldownMs: 60_000,
        webhookUrl: null,
      },
      pino({ level: "silent" }),
      () => now,
    );

    alerts.recordUnknownUsername("198.51.100.5", "guess1");
    alerts.recordUnknownUsername("198.51.100.5", "guess2");
    expect(readdirSync(dir)).toEqual([]);

    now += 1_000;
    alerts.recordUnknownUsername("198.51.100.5", "guess3");
    await alerts.close();

    const records = readFileSync(join(dir, "2026-12-16.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      reason: "unknown_username_probe",
      clientIp: "198.51.100.5",
      username: "guess3",
      count: 3,
    });
  });

  it("prunes daily alert files older than retentionDays on startup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-security-alerts-"));
    tempDirs.push(dir);
    const oldFile = join(dir, "2026-11-20.ndjson");
    const recentFile = join(dir, "2026-12-10.ndjson");
    writeFileSync(oldFile, "{}\n", "utf8");
    writeFileSync(recentFile, "{}\n", "utf8");

    const alerts = createRelaySecurityAlertService(
      {
        enabled: true,
        dir,
        retentionDays: 14,
        unknownUsernameThreshold: 10,
        windowMs: 60_000,
        cooldownMs: 60_000,
        webhookUrl: null,
      },
      pino({ level: "silent" }),
      () => Date.parse("2026-12-16T12:00:00.000Z"),
    );

    await alerts.close();

    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(recentFile)).toBe(true);
  });
});
