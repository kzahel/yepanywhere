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

/** Follows one record byte by byte until its `field` string is complete. */
class RecordFieldScanner {
  private depth = 0;
  private inString = false;
  private escaped = false;
  // At depth 1: whether the next string is a key, and whether the value now
  // expected belongs to `field`.
  private expectKey = false;
  private expectValue = false;
  // Raw bytes of the depth-1 string being read, quotes included.
  private captured: number[] | null = null;
  private isObject: boolean | undefined;
  private readonly key: string;

  constructor(field: string) {
    this.key = JSON.stringify(field);
  }

  /** Take the record's next byte; returns the value once it is complete. */
  accept(byte: number): string | null {
    if (this.isObject === false) return null;
    if (this.inString) return this.acceptStringByte(byte);
    this.acceptStructuralByte(byte);
    return null;
  }

  private acceptStringByte(byte: number): string | null {
    if (this.captured) {
      this.captured.push(byte);
      if (this.captured.length > MAX_VALUE_BYTES) this.captured = null;
    }
    if (this.escaped) this.escaped = false;
    else if (byte === BACKSLASH) this.escaped = true;
    else if (byte === QUOTE) {
      this.inString = false;
      if (this.depth === 1) return this.completeString();
    }
    return null;
  }

  private completeString(): string | null {
    const text = this.captured && Buffer.from(this.captured).toString("utf8");
    this.captured = null;
    if (this.expectKey) {
      this.expectKey = false;
      this.expectValue = text === this.key;
      return null;
    }
    // An empty string counts as no value.
    return (this.expectValue && text && parseString(text)) || null;
  }

  private acceptStructuralByte(byte: number): void {
    switch (byte) {
      case QUOTE:
        this.inString = true;
        this.captured =
          this.depth === 1 && (this.expectKey || this.expectValue)
            ? [byte]
            : null;
        break;
      case 0x7b: // {
      case 0x5b: // [
        if (this.depth === 0) this.isObject = this.expectKey = byte === 0x7b;
        this.depth++;
        break;
      case 0x7d: // }
      case 0x5d: // ]
        this.depth--;
        break;
      case 0x2c: // ,
        if (this.depth === 1) {
          this.expectKey = true;
          this.expectValue = false;
        }
        break;
      default:
        break;
    }
  }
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
  const scanner = new RecordFieldScanner(field);
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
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
      const value = scanner.accept(byte);
      if (value !== null) return { value, nextRecord: null };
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
