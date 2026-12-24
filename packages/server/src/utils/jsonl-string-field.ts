import type { FileHandle } from "node:fs/promises";

const CHUNK_BYTES = 64 * 1024;
const MAX_VALUE_BYTES = 32 * 1024;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

export interface JsonlRecordField {
  /** The field's string value, or null when the record has no such string. */
  value: string | null;
  /** Where the next record starts; null when this one was not read to its end. */
  nextRecord: number | null;
}

/**
 * Read one top-level string field of the JSONL record starting at `start`,
 * without holding the record. Text inside other strings and fields of nested
 * objects never match. Reading stops as soon as the value is complete, at the
 * end of the record, or at byte `end`; memory stays at one chunk plus the
 * value whatever the record's size.
 */
export async function readJsonlRecordStringField(
  file: FileHandle,
  start: number,
  end: number,
  field: string,
): Promise<JsonlRecordField> {
  const key = JSON.stringify(field);
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  let depth = 0;
  let inString = false;
  let escaped = false;
  // At depth 1: whether the next string is a key, and whether the value now
  // expected belongs to `field`.
  let expectKey = false;
  let expectValue = false;
  // Raw bytes of the depth-1 string being read, quotes included.
  let captured: number[] | null = null;
  let isObject: boolean | undefined;

  let offset = start;
  while (offset < end) {
    const { bytesRead } = await file.read(
      chunk,
      0,
      Math.min(CHUNK_BYTES, end - offset),
      offset,
    );
    if (bytesRead === 0) break;
    for (let index = 0; index < bytesRead; index++) {
      const byte = chunk[index]!;
      if (byte === NEWLINE) {
        return { value: null, nextRecord: offset + index + 1 };
      }
      if (isObject === false) continue;
      if (inString) {
        if (captured) {
          captured.push(byte);
          if (captured.length > MAX_VALUE_BYTES) captured = null;
        }
        if (escaped) escaped = false;
        else if (byte === BACKSLASH) escaped = true;
        else if (byte === QUOTE) {
          inString = false;
          if (depth !== 1) continue;
          const text: string | null =
            captured && Buffer.from(captured).toString("utf8");
          captured = null;
          if (expectKey) {
            expectKey = false;
            expectValue = text === key;
          } else if (expectValue && text) {
            const value = parseString(text);
            if (value) return { value, nextRecord: null };
          }
        }
        continue;
      }
      switch (byte) {
        case QUOTE:
          inString = true;
          captured = depth === 1 && (expectKey || expectValue) ? [byte] : null;
          break;
        case 0x7b: // {
        case 0x5b: // [
          if (depth === 0) isObject = expectKey = byte === 0x7b;
          depth++;
          break;
        case 0x7d: // }
        case 0x5d: // ]
          depth--;
          break;
        case 0x2c: // ,
          if (depth === 1) {
            expectKey = true;
            expectValue = false;
          }
          break;
        default:
          break;
      }
    }
    offset += bytesRead;
  }
  return { value: null, nextRecord: null };
}

function parseString(text: string): string | null {
  try {
    return JSON.parse(text) as string;
  } catch {
    return null;
  }
}
