import { execFile } from "node:child_process";

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BUFFER = 64 * 1024;
const PROBE_AVAILABLE_TTL_MS = 5 * 60 * 1000;
const PROBE_MISSING_TTL_MS = 60 * 1000;

const EXTRACT_TIMEOUT_MS = 5_000;
const EXTRACT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_FRAME_WIDTH = 960;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

interface ProbeCacheEntry {
  available: boolean;
  expiresAt: number;
}

const probeCache = new Map<string, ProbeCacheEntry>();
const probeInFlight = new Map<string, Promise<boolean>>();

function resolveFfmpegCommand(): string {
  return process.env.YEP_FFMPEG_PATH?.trim() || "ffmpeg";
}

export function clearFfmpegProbeCache(): void {
  probeCache.clear();
}

function runFfmpegProbe(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      command,
      ["-version"],
      {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error) => {
        resolve(!error);
      },
    );
  });
}

export async function detectFfmpeg(options?: {
  command?: string;
  forceRefresh?: boolean;
}): Promise<boolean> {
  const command = options?.command ?? resolveFfmpegCommand();
  const now = Date.now();
  if (!options?.forceRefresh) {
    const cached = probeCache.get(command);
    if (cached && now < cached.expiresAt) return cached.available;
  }
  const existing = probeInFlight.get(command);
  if (existing !== undefined) return existing;
  const probe = runFfmpegProbe(command)
    .then((available) => {
      probeCache.set(command, {
        available,
        expiresAt:
          Date.now() +
          (available ? PROBE_AVAILABLE_TTL_MS : PROBE_MISSING_TTL_MS),
      });
      return available;
    })
    .finally(() => {
      if (probeInFlight.get(command) === probe) probeInFlight.delete(command);
    });
  probeInFlight.set(command, probe);
  return probe;
}

export function extractVideoFramePng(
  filePath: string,
  options?: { command?: string; timeoutMs?: number },
): Promise<Buffer | undefined> {
  const command = options?.command ?? resolveFfmpegCommand();
  const args = [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-threads",
    "1",
    // Confine ffmpeg's input side to local files so playlist/container inputs
    // cannot trigger network or nested protocol reads.
    "-protocol_whitelist",
    "file",
    "-i",
    `file:${filePath}`,
    "-frames:v",
    "1",
    "-an",
    "-sn",
    "-dn",
    "-vf",
    `scale='min(${MAX_FRAME_WIDTH},iw)':-1`,
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "pipe:1",
  ];
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        encoding: "buffer",
        timeout: options?.timeoutMs ?? EXTRACT_TIMEOUT_MS,
        maxBuffer: EXTRACT_MAX_BUFFER,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout) => {
        if (
          error ||
          !Buffer.isBuffer(stdout) ||
          stdout.length < PNG_SIGNATURE.length ||
          !stdout.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
        ) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}
