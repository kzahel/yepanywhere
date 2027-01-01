export interface MediaDownloadProgress {
  loaded: number;
  total: number | null;
}

const byteUnits = ["B", "KB", "MB", "GB"];

function unitIndex(bytes: number): number {
  let index = 0;
  while (index < byteUnits.length - 1 && bytes >= 1024 ** (index + 1)) {
    index++;
  }
  return index;
}

function formatInUnit(bytes: number, index: number): number {
  return Number((bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1));
}

export function formatDownloadBytes(bytes: number): string {
  const index = unitIndex(bytes);
  return `${formatInUnit(bytes, index)} ${byteUnits[index]}`;
}

export function formatDownloadProgress({
  loaded,
  total,
}: MediaDownloadProgress): string {
  if (total === null || total <= 0) return formatDownloadBytes(loaded);
  const index = unitIndex(total);
  const percent = Math.min(100, Math.round((loaded / total) * 100));
  return `${formatInUnit(loaded, index)} / ${formatDownloadBytes(total)} (${percent}%)`;
}

export function readMediaContentLength(headers: Headers): number | null {
  const value = headers.get("content-length");
  if (value === null || !/^\d+$/.test(value)) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : null;
}
