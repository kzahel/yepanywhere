import { createReadStream, type Stats } from "node:fs";
import { type FileHandle, open, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { readFileHandleBounded } from "../utils/projectFileAccess.js";
import { isLikelyUtf8Text } from "../utils/utf8Text.js";

/** The most bytes a targeted window or exact range of a file may carry (1MB). */
export const MAX_TARGET_WINDOW_SIZE = 1024 * 1024;
const TEXT_SNIFF_BYTES = 8192;

export interface LineRange {
  end: number;
  start: number;
}

export interface TextContentSlice {
  content: string;
  endLine: number;
  startLine: number;
  totalLines?: number;
  truncated: boolean;
}

export type FileReadSource = string | FileHandle;

function createTextReadStream(source: FileReadSource) {
  return typeof source === "string"
    ? createReadStream(source, { encoding: "utf8" })
    : source.createReadStream({
        autoClose: false,
        encoding: "utf8",
        start: 0,
      });
}

export async function readUtf8Bounded(
  source: FileReadSource,
  maxBytes: number,
): Promise<string | null> {
  if (typeof source === "string") {
    const content = await readFile(source);
    return content.byteLength <= maxBytes ? content.toString("utf8") : null;
  }
  const content = await readFileHandleBounded(source, maxBytes);
  return content?.toString("utf8") ?? null;
}

interface LineEntry {
  bytes: number;
  lineNumber: number;
  text: string;
}

function lineBytes(text: string): number {
  return Buffer.byteLength(`${text}\n`, "utf8");
}

export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
}

function trimLineWindowToBudget(
  lines: LineEntry[],
  byteBudget: number,
): number {
  let bytes = lines.reduce((total, line) => total + line.bytes, 0);
  while (bytes > byteBudget && lines.length > 0) {
    const removed = lines.shift();
    bytes -= removed?.bytes ?? 0;
  }
  return bytes;
}

export async function readTargetedTextWindow(
  source: FileReadSource,
  range: LineRange,
): Promise<TextContentSlice> {
  const beforeLines: LineEntry[] = [];
  const targetLines: LineEntry[] = [];
  const afterLines: LineEntry[] = [];
  let beforeBytes = 0;
  let targetBytes = 0;
  let afterBytes = 0;
  let lineNumber = 0;
  let completed = true;

  const stream = createTextReadStream(source);
  const reader = createInterface({
    crlfDelay: Number.POSITIVE_INFINITY,
    input: stream,
  });

  try {
    for await (const line of reader) {
      lineNumber += 1;
      const entry: LineEntry = {
        bytes: lineBytes(line),
        lineNumber,
        text: line,
      };

      if (lineNumber < range.start) {
        beforeLines.push(entry);
        beforeBytes += entry.bytes;
        beforeBytes = trimLineWindowToBudget(
          beforeLines,
          Math.floor(MAX_TARGET_WINDOW_SIZE / 2),
        );
        continue;
      }

      if (lineNumber <= range.end) {
        const remainingTargetBytes = MAX_TARGET_WINDOW_SIZE - targetBytes;
        if (remainingTargetBytes <= 0) {
          completed = false;
          break;
        }
        if (entry.bytes > remainingTargetBytes) {
          beforeLines.length = 0;
          afterLines.length = 0;
          beforeBytes = 0;
          afterBytes = 0;
          if (targetLines.length === 0) {
            const text = truncateUtf8(entry.text, MAX_TARGET_WINDOW_SIZE);
            targetLines.push({
              bytes: Buffer.byteLength(text, "utf8"),
              lineNumber,
              text,
            });
            targetBytes = targetLines[0]?.bytes ?? 0;
          }
          completed = false;
          break;
        }

        targetLines.push(entry);
        targetBytes += entry.bytes;
        const beforeBudget = Math.max(
          0,
          Math.floor((MAX_TARGET_WINDOW_SIZE - targetBytes) / 2),
        );
        beforeBytes = trimLineWindowToBudget(beforeLines, beforeBudget);
        if (targetBytes >= MAX_TARGET_WINDOW_SIZE) {
          beforeLines.length = 0;
          beforeBytes = 0;
          completed = false;
          break;
        }
        continue;
      }

      const remaining =
        MAX_TARGET_WINDOW_SIZE - beforeBytes - targetBytes - afterBytes;
      if (remaining <= 0 || entry.bytes > remaining) {
        completed = false;
        break;
      }
      afterLines.push(entry);
      afterBytes += entry.bytes;
    }
  } finally {
    reader.close();
    stream.destroy();
  }

  const included = [...beforeLines, ...targetLines, ...afterLines];
  if (included.length === 0) {
    return {
      content: "",
      endLine: lineNumber,
      startLine: 1,
      totalLines: completed ? lineNumber : undefined,
      truncated: true,
    };
  }

  const startLine = included[0]?.lineNumber ?? 1;
  const endLine = included.at(-1)?.lineNumber ?? startLine;
  return {
    content: included.map((line) => line.text).join("\n"),
    endLine,
    startLine,
    totalLines: completed ? lineNumber : undefined,
    truncated: startLine > 1 || !completed,
  };
}

export function sliceContentToRange(
  content: string,
  range: LineRange,
): TextContentSlice {
  const lines = content.split("\n");
  const startIndex = Math.max(0, range.start - 1);
  const endIndex = Math.min(lines.length, range.end);
  const selected = lines.slice(startIndex, endIndex);
  const endLine =
    selected.length > 0 ? range.start + selected.length - 1 : range.start;
  return {
    content: selected.join("\n"),
    endLine,
    startLine: range.start,
    totalLines: lines.length,
    truncated: range.start > 1 || endLine < lines.length,
  };
}

export async function readExactTextRange(
  source: FileReadSource,
  range: LineRange,
): Promise<TextContentSlice> {
  const selected: LineEntry[] = [];
  let bytes = 0;
  let lineNumber = 0;
  let completed = true;

  const stream = createTextReadStream(source);
  const reader = createInterface({
    crlfDelay: Number.POSITIVE_INFINITY,
    input: stream,
  });

  try {
    for await (const line of reader) {
      lineNumber += 1;
      if (lineNumber < range.start) {
        continue;
      }
      if (lineNumber > range.end) {
        completed = false;
        break;
      }

      const entry: LineEntry = {
        bytes: lineBytes(line),
        lineNumber,
        text: line,
      };
      if (bytes + entry.bytes > MAX_TARGET_WINDOW_SIZE) {
        if (selected.length === 0) {
          const text = truncateUtf8(entry.text, MAX_TARGET_WINDOW_SIZE);
          selected.push({
            bytes: Buffer.byteLength(text, "utf8"),
            lineNumber,
            text,
          });
        }
        completed = false;
        break;
      }
      selected.push(entry);
      bytes += entry.bytes;
    }
  } finally {
    reader.close();
    stream.destroy();
  }

  const startLine = selected[0]?.lineNumber ?? range.start;
  const endLine = selected.at(-1)?.lineNumber ?? startLine;
  return {
    content: selected.map((line) => line.text).join("\n"),
    endLine,
    startLine,
    totalLines: completed ? lineNumber : undefined,
    truncated: startLine > 1 || !completed,
  };
}

export async function isSniffedTextFile(
  source: FileReadSource,
  stats: Stats,
): Promise<boolean> {
  if (stats.size === 0) {
    return true;
  }

  const bytesToRead = Math.min(stats.size, TEXT_SNIFF_BYTES);
  const buffer = Buffer.alloc(bytesToRead);
  const file = typeof source === "string" ? await open(source, "r") : source;
  try {
    const { bytesRead } = await file.read(buffer, 0, bytesToRead, 0);
    return isLikelyUtf8Text(buffer.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    if (typeof source === "string") await file.close();
  }
}
