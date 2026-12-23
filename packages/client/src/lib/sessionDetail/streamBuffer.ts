import type { Message } from "../../types";

export type SessionDetailStreamBuffer = Message[];

export function createSessionDetailStreamBuffer(): SessionDetailStreamBuffer {
  return [];
}

export function bufferSessionDetailStreamMessage(
  buffer: SessionDetailStreamBuffer,
  message: Message,
): void {
  buffer.push(message);
}

export function drainSessionDetailStreamBuffer(
  buffer: SessionDetailStreamBuffer,
): Message[] {
  const drained = buffer.slice();
  resetSessionDetailStreamBuffer(buffer);
  return drained;
}

export function resetSessionDetailStreamBuffer(
  buffer: SessionDetailStreamBuffer,
): void {
  buffer.length = 0;
}
