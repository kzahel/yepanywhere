import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { iterateJsonlRecords } from "@yep-anywhere/shared/jsonl";
import type { RelayTelemetryEvent } from "./telemetry.js";

interface DailyVersionStats {
  installsByVersion: Record<string, string[]>;
  clientConnectSuccesses: number;
}

interface DailyVersionStatsAccumulator {
  installsByVersion: Map<string, Set<string>>;
  clientConnectSuccesses: number;
}

interface SamplePoint {
  timestamp: string;
  waiting: number;
  pairs: number;
}

interface RelayStatsSummary {
  dailyStats: Record<string, DailyVersionStats>;
  recentSamples: SamplePoint[];
}

function createDayStats(): DailyVersionStatsAccumulator {
  return {
    installsByVersion: new Map(),
    clientConnectSuccesses: 0,
  };
}

function getDayStats(
  days: Map<string, DailyVersionStatsAccumulator>,
  day: string,
): DailyVersionStatsAccumulator {
  let dayStats = days.get(day);
  if (!dayStats) {
    dayStats = createDayStats();
    days.set(day, dayStats);
  }
  return dayStats;
}

function recordEvent(
  days: Map<string, DailyVersionStatsAccumulator>,
  recentSamples: SamplePoint[],
  event: RelayTelemetryEvent,
  recentCutoffMs: number,
): void {
  if (typeof event.timestamp !== "string") {
    return;
  }

  const dayStats = getDayStats(days, event.timestamp.slice(0, 10));

  if (event.event === "server_register") {
    const version = event.appVersion ?? "unknown";
    const installId = event.installId ?? event.username;
    let installs = dayStats.installsByVersion.get(version);
    if (!installs) {
      installs = new Set();
      dayStats.installsByVersion.set(version, installs);
    }
    installs.add(installId);
  }

  if (event.event === "client_connect_success") {
    dayStats.clientConnectSuccesses += 1;
  }

  if (event.event !== "connection_sample") {
    return;
  }

  const eventTime = new Date(event.timestamp).getTime();
  if (eventTime < recentCutoffMs) {
    return;
  }

  recentSamples.push({
    timestamp: event.timestamp,
    waiting: event.waiting,
    pairs: event.pairs,
  });
}

async function parseEventsFile(
  filePath: string,
  onEvent: (event: RelayTelemetryEvent) => void,
): Promise<void> {
  try {
    const stream = createReadStream(filePath, { encoding: "utf8" });
    for await (const { line } of iterateJsonlRecords(stream)) {
      if (!line.trim()) continue;
      try {
        onEvent(JSON.parse(line) as RelayTelemetryEvent);
      } catch {
        // Ignore malformed lines.
      }
    }
  } catch {
    // Ignore files that disappear or cannot be opened while stats are read.
  }
}

function finalizeDailyStats(
  days: Map<string, DailyVersionStatsAccumulator>,
): Record<string, DailyVersionStats> {
  return Object.fromEntries(
    Array.from(days.entries()).map(([day, stats]) => [
      day,
      {
        installsByVersion: Object.fromEntries(
          Array.from(stats.installsByVersion.entries()).map(
            ([version, installs]) => [version, [...installs]],
          ),
        ),
        clientConnectSuccesses: stats.clientConnectSuccesses,
      },
    ]),
  );
}

async function loadStats(eventsDir: string): Promise<RelayStatsSummary> {
  const days = new Map<string, DailyVersionStatsAccumulator>();
  const recentSamples: SamplePoint[] = [];
  const recentCutoffMs = Date.now() - 24 * 60 * 60 * 1000;

  let files: string[];
  try {
    files = (await readdir(eventsDir))
      .filter((file) => file.endsWith(".ndjson"))
      .sort();
  } catch {
    return { dailyStats: {}, recentSamples };
  }

  for (const file of files) {
    await parseEventsFile(path.join(eventsDir, file), (event) => {
      recordEvent(days, recentSamples, event, recentCutoffMs);
    });
  }

  recentSamples.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  return {
    dailyStats: finalizeDailyStats(days),
    recentSamples,
  };
}

function sortVersions(versions: string[]): string[] {
  return [...versions].sort((a, b) => {
    const aa = a.replace(/^v/, "").split("-")[0]?.split(".") ?? [];
    const bb = b.replace(/^v/, "").split("-")[0]?.split(".") ?? [];
    const max = Math.max(aa.length, bb.length);
    for (let i = 0; i < max; i++) {
      const diff =
        (Number.parseInt(aa[i] ?? "0", 10) || 0) -
        (Number.parseInt(bb[i] ?? "0", 10) || 0);
      if (diff !== 0) return diff;
    }
    return a.localeCompare(b);
  });
}

const VERSION_COLORS = [
  "#64748b",
  "#dc2626",
  "#ea580c",
  "#16a34a",
  "#2563eb",
  "#7c3aed",
  "#0891b2",
  "#db2777",
];

interface ChartSeries {
  label: string;
  data: number[];
  color: string;
  strokeWidth: number;
  pointRadius: number;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderLineChartSvg(labels: string[], series: ChartSeries[]): string {
  const width = 960;
  const height = 280;
  const padLeft = 48;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  let maxVal = 1;
  for (const s of series) {
    for (const v of s.data) {
      if (v > maxVal) maxVal = v;
    }
  }
  const yTicks = 4;
  const yStep = Math.max(1, Math.ceil(maxVal / yTicks));
  const yMax = yStep * yTicks;

  const xFor = (i: number): number =>
    labels.length <= 1
      ? padLeft + plotW / 2
      : padLeft + (i / (labels.length - 1)) * plotW;
  const yFor = (v: number): number => padTop + plotH - (v / yMax) * plotH;

  const gridLines: string[] = [];
  for (let t = 0; t <= yTicks; t++) {
    const val = t * yStep;
    const y = yFor(val).toFixed(1);
    gridLines.push(
      `<line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" stroke="#e2e8f0" stroke-width="1"/>`,
      `<text x="${padLeft - 8}" y="${y}" text-anchor="end" dominant-baseline="middle" fill="#64748b" font-size="11">${val}</text>`,
    );
  }

  const maxXLabels = 8;
  const xStep = Math.max(1, Math.ceil(labels.length / maxXLabels));
  const xLabels: string[] = [];
  for (let i = 0; i < labels.length; i += xStep) {
    const x = xFor(i).toFixed(1);
    const label = escapeHtml(labels[i] ?? "");
    xLabels.push(
      `<text x="${x}" y="${height - 10}" text-anchor="middle" fill="#64748b" font-size="11">${label}</text>`,
    );
  }
  if (labels.length > 1 && (labels.length - 1) % xStep !== 0) {
    const lastIdx = labels.length - 1;
    xLabels.push(
      `<text x="${xFor(lastIdx).toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="#64748b" font-size="11">${escapeHtml(labels[lastIdx] ?? "")}</text>`,
    );
  }

  const paths = series.map((s) => {
    const coords = s.data.map((v, i) => ({
      x: xFor(i).toFixed(1),
      y: yFor(v).toFixed(1),
      v,
      label: labels[i] ?? "",
    }));
    const polyline =
      coords.length > 1
        ? `<polyline fill="none" stroke="${s.color}" stroke-width="${s.strokeWidth}" points="${coords.map((c) => `${c.x},${c.y}`).join(" ")}"/>`
        : "";
    const circles = coords
      .map(
        (c) =>
          `<circle cx="${c.x}" cy="${c.y}" r="${s.pointRadius}" fill="${s.color}"><title>${escapeHtml(s.label)} (${escapeHtml(c.label)}): ${c.v}</title></circle>`,
      )
      .join("");
    return `${polyline}${circles}`;
  });

  const legend = series
    .map(
      (s) =>
        `<span class="legend-item"><span class="legend-swatch" style="background:${s.color}"></span>${escapeHtml(s.label)}</span>`,
    )
    .join("");

  return `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img">${gridLines.join("")}${xLabels.join("")}${paths.join("")}</svg><div class="legend">${legend}</div>`;
}

function buildStatsHtml(eventsDir: string, summary: RelayStatsSummary): string {
  const { dailyStats, recentSamples } = summary;
  const dates = Object.keys(dailyStats).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const versionSet = new Set<string>();
  for (const dayStats of Object.values(dailyStats)) {
    for (const version of Object.keys(dayStats.installsByVersion)) {
      versionSet.add(version);
    }
  }
  const versions = sortVersions([...versionSet]);
  const versionSeries: ChartSeries[] = versions.map((version, index) => ({
    label: version,
    data: dates.map(
      (date) => dailyStats[date]?.installsByVersion[version]?.length ?? 0,
    ),
    color: VERSION_COLORS[index % VERSION_COLORS.length] ?? "#64748b",
    strokeWidth: 2,
    pointRadius: 3,
  }));

  const totalUniqueInstalls = dates.map((date) => {
    const installs = new Set<string>();
    for (const ids of Object.values(
      dailyStats[date]?.installsByVersion ?? {},
    )) {
      for (const id of ids) installs.add(id);
    }
    return installs.size;
  });
  versionSeries.push({
    label: "All versions",
    data: totalUniqueInstalls,
    color: "#111827",
    strokeWidth: 2.5,
    pointRadius: 3,
  });

  const sampleLabels = recentSamples.map((sample) =>
    sample.timestamp.slice(11, 16),
  );
  const waitingData = recentSamples.map((sample) => sample.waiting);
  const pairsData = recentSamples.map((sample) => sample.pairs);
  const trafficSeries: ChartSeries[] = [
    {
      label: "waiting",
      data: waitingData,
      color: "#2563eb",
      strokeWidth: 2,
      pointRadius: 2,
    },
    {
      label: "pairs",
      data: pairsData,
      color: "#16a34a",
      strokeWidth: 2,
      pointRadius: 2,
    },
  ];

  const connectSuccesses7d = dates
    .slice(-7)
    .reduce(
      (sum, date) => sum + (dailyStats[date]?.clientConnectSuccesses ?? 0),
      0,
    );
  const generatedAt = new Date().toISOString().slice(0, 16).replace("T", " ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Yep Relay Stats</title>
<style>
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  max-width: 1200px;
  margin: 32px auto;
  padding: 0 20px 40px;
  background: #f8fafc;
  color: #0f172a;
}
h1 { font-size: 22px; margin-bottom: 6px; }
.subtitle { color: #475569; margin-bottom: 20px; }
.grid {
  display: grid;
  gap: 20px;
}
.card {
  background: white;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 18px;
}
.chart-wrap {
  position: relative;
}
.chart-svg {
  width: 100%;
  height: auto;
  display: block;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  justify-content: center;
  margin-top: 10px;
  font-size: 13px;
  color: #334155;
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.legend-swatch {
  width: 10px;
  height: 10px;
  border-radius: 9999px;
  display: inline-block;
}
.meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 24px;
  margin-top: 14px;
  color: #64748b;
  font-size: 13px;
}
.empty {
  color: #64748b;
  font-style: italic;
}
</style>
</head>
<body>
<h1>Yep Relay Stats</h1>
<div class="subtitle">Daily rolled telemetry from <code>${escapeHtml(eventsDir)}</code></div>
<div class="grid">
  <section class="card">
    <h2>Remote-active installs by version</h2>
    ${
      dates.length === 0
        ? '<p class="empty">No telemetry data yet.</p>'
        : `<div class="chart-wrap">${renderLineChartSvg(dates, versionSeries)}</div>`
    }
    <div class="meta">
      <span>Days: ${dates.length}</span>
      <span>Versions seen: ${versions.length}</span>
      <span>Client connects, trailing 7d: ${connectSuccesses7d}</span>
    </div>
  </section>
  <section class="card">
    <h2>Relay traffic, last 24 hours</h2>
    ${
      recentSamples.length === 0
        ? '<p class="empty">No connection samples yet.</p>'
        : `<div class="chart-wrap">${renderLineChartSvg(sampleLabels, trafficSeries)}</div>`
    }
    <div class="meta">
      <span>Samples: ${recentSamples.length}</span>
      <span>Generated ${generatedAt} UTC</span>
    </div>
  </section>
</div>
</body>
</html>`;
}

export async function generateRelayStatsHtml(
  eventsDir: string,
): Promise<string> {
  const summary = await loadStats(eventsDir);
  return buildStatsHtml(eventsDir, summary);
}
