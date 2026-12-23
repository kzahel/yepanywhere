import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  ModelInfo,
  ProviderSubscriptionUsage,
  ProviderSubscriptionUsageWindow,
} from "@yep-anywhere/shared";
import { stripYaControlPlaneCredentials } from "./env-filter.js";

const QUOTA_FAMILIES = [
  {
    bucket: "gemini",
    label: "Gemini",
    model: /^gemini-(?!4-(?:argon|carbon)(?:-|$)|pro-orchestrator-)/,
  },
  {
    bucket: "gemini-argon-wtu",
    label: "Gemini Argon",
    model: /^gemini-4-argon(?:-|$)/,
  },
  {
    bucket: "gemini-carbon-wtu",
    label: "Gemini Carbon",
    model: /^gemini-4-carbon(?:-|$)/,
  },
  {
    bucket: "gemini-carbon",
    label: "Gemini Carbon",
    model: /^gemini-4-carbon(?:-|$)/,
  },
  { bucket: "3p", label: "Claude & GPT", model: /^(?:claude|gpt)-/ },
] as const;

const WINDOWS = { "5h": 300, weekly: 10_080 } as const;
const BUCKETS = QUOTA_FAMILIES.flatMap((family) =>
  Object.entries(WINDOWS).map(([window, minutes]) => ({
    ...family,
    id: `${family.bucket}-${window}`,
    minutes,
  })),
);

export interface QuotaReading {
  quota: Record<string, { remaining_fraction: number; reset_time?: string }>;
  fetchedAt: string;
}

const execFileAsync = promisify(execFile);

/**
 * `agy` waits up to 10 s on a stalled backend call before it prints limits it
 * already has, so a shorter deadline loses every reading while that lasts.
 */
const READ_TIMEOUT_MS = 30_000;
/** How long a reading may stand in for later reads that fail. */
const RETAIN_READING_MS = 60 * 60_000;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function parseUsage(stdout: string): QuotaReading | null {
  const reply = asRecord(JSON.parse(stdout));
  const command = asRecord(reply?.command);
  const groups = asRecord(command?.data)?.groups;
  if (
    reply?.status !== "SUCCESS" ||
    command?.name !== "usage" ||
    !Array.isArray(groups)
  ) {
    return null;
  }

  const quota: QuotaReading["quota"] = {};
  const knownBuckets = new Set(BUCKETS.map(({ id }) => id));
  for (const group of groups) {
    const buckets = asRecord(group)?.buckets;
    if (!Array.isArray(buckets)) continue;
    for (const item of buckets) {
      const bucket = asRecord(item);
      const id = bucket?.id;
      const fraction = bucket?.remaining_fraction;
      if (
        typeof id !== "string" ||
        !knownBuckets.has(id) ||
        quota[id] ||
        bucket?.disabled === true ||
        typeof fraction !== "number" ||
        !Number.isFinite(fraction) ||
        fraction < 0 ||
        fraction > 1
      )
        continue;
      quota[id] = {
        remaining_fraction: fraction,
        reset_time:
          typeof bucket?.reset_time === "string" &&
          bucket.reset_time.length <= 64
            ? bucket.reset_time
            : undefined,
      };
    }
  }
  return Object.keys(quota).length > 0
    ? { quota, fetchedAt: new Date().toISOString() }
    : null;
}

export function canProbeAntigravityUsage(): boolean {
  return (
    (process.platform === "darwin" || process.platform === "linux") &&
    !process.env.CLOUD_CODE_URL &&
    !process.env.AGY_LLM_GATEWAY_URL &&
    !process.env.AGY_ACP_CCPA_PROJECT &&
    !process.env.GEMINI_API_KEY &&
    !process.env.GOOGLE_API_KEY
  );
}

export async function probeAntigravityUsage(
  command: string,
): Promise<QuotaReading | null> {
  const directory = await mkdtemp(join(tmpdir(), "ya-agy-usage-"));
  try {
    const { stdout } = await execFileAsync(command, ["usage", "--json"], {
      cwd: directory,
      env: {
        ...stripYaControlPlaneCredentials(process.env),
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        BROWSER: "/usr/bin/false",
      },
      timeout: READ_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
    });
    return parseUsage(stdout);
  } catch {
    return null;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A recent reading without the windows that have reset since it was made. */
export function retainedAntigravityReading(
  reading: QuotaReading | undefined,
  now = Date.now(),
): QuotaReading | null {
  if (!reading || now - Date.parse(reading.fetchedAt) > RETAIN_READING_MS)
    return null;
  return {
    ...reading,
    quota: Object.fromEntries(
      Object.entries(reading.quota).filter(([, { reset_time }]) => {
        const reset = Date.parse(reset_time ?? "");
        return !(reset > 0 && reset <= now);
      }),
    ),
  };
}

export function normalizeAntigravityUsage(
  reading: QuotaReading | null,
  models: readonly ModelInfo[],
): ProviderSubscriptionUsage | null {
  if (!reading) return null;
  const windows: ProviderSubscriptionUsageWindow[] = [];
  for (const bucket of BUCKETS) {
    const quota = reading.quota[bucket.id];
    if (!quota) continue;
    const modelIds = models
      .filter(({ id }) => bucket.model.test(id))
      .map(({ id }) => id);
    if (modelIds.length === 0) continue;
    // A window with no usage yet reports the Unix epoch as its reset time.
    const reset = Date.parse(quota.reset_time ?? "");
    windows.push({
      id: `antigravity:${bucket.id}`,
      usedPercent: (1 - quota.remaining_fraction) * 100,
      windowDurationMinutes: bucket.minutes,
      resetsAt: reset > 0 ? new Date(reset).toISOString() : undefined,
      scope: { type: "models", label: bucket.label, modelIds },
    });
  }
  return windows.length > 0
    ? { provider: "antigravity", windows, fetchedAt: reading.fetchedAt }
    : null;
}
