import { fetchJSON } from "../../api/client";
import type { ConnectionSpeechSocket } from "../connection/types";
import type {
  SpeechProviderOptions,
  SpeechTranscriptionContext,
  SpeechTranscriptionResultMetadata,
  SpeechWordTimestamp,
} from "./SpeechProvider";

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buffer));
}

interface TranscribeResponse {
  text: string;
  transcriptionId?: string;
}

/** Transcribe a complete recording without interpreting dictation commands. */
export async function transcribeSpeechAudio(
  audio: Blob,
  backendId: string,
  options: SpeechProviderOptions = {},
): Promise<TranscribeResponse> {
  const { textBeforeCursor, ...context } =
    options.getTranscriptionContext?.() ?? {};
  return fetchJSON<TranscribeResponse>("/speech/transcribe", {
    method: "POST",
    body: JSON.stringify({
      backendId,
      mimeType: audio.type,
      model: browserSelectedSpeechModel(backendId, options),
      audioBase64: await blobToBase64(audio),
      context,
      prompt:
        backendId === "ya-whisper" ? textBeforeCursor?.slice(-8000) : undefined,
    }),
  });
}

interface PrewarmResponse {
  ok: boolean;
}

export interface SpeechWsMessage {
  type?: "ready" | "interim" | "final" | "error";
  text?: string;
  message?: string;
  transcriptionId?: string;
  isFinal?: boolean;
  speechFinal?: boolean;
  start?: number;
  duration?: number;
  words?: SpeechWordTimestamp[];
}

export type SpeechStreamingSocket = WebSocket | ConnectionSpeechSocket;

/**
 * Model id this browser sends with a speech prewarm or transcribe request.
 * Only the backends whose model the browser can choose answer one; `ya-granite`
 * and the cloud backends answer undefined, so their server-side model setting
 * decides. See `topics/pluggable-speech-recognition.md`.
 */
export function browserSelectedSpeechModel(
  backendId: string,
  options: Pick<SpeechProviderOptions, "parakeetModel" | "whisperModel">,
): string | undefined {
  if (backendId === "ya-parakeet" || backendId === "ya-nemo") {
    return options.parakeetModel;
  }
  if (backendId === "ya-whisper") return options.whisperModel;
  return undefined;
}

export async function prewarmYaServerSpeechBackend(
  backendId: string,
  model?: string,
): Promise<void> {
  await fetchJSON<PrewarmResponse>("/speech/prewarm", {
    method: "POST",
    body: JSON.stringify({
      backendId,
      ...(model ? { model } : {}),
    }),
  });
}

export function withSpeechContextMetadata(
  metadata: SpeechTranscriptionResultMetadata | undefined,
  context: SpeechTranscriptionContext | undefined,
): SpeechTranscriptionResultMetadata | undefined {
  if (!context?.speechTargetId) return metadata;
  return { ...metadata, speechTargetId: context.speechTargetId };
}

export function speechWsUrl(basePath: string): string {
  const normalizedBase = basePath.replace(/\/$/, "");
  const url = new URL(`${normalizedBase}/api/speech/ws`, window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
