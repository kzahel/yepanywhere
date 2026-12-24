/**
 * Speech-recognition methods exposed in the UI.
 *
 * `browser-native` is the client-side escape hatch. Every server-routed
 * method comes directly from `/api/version.voiceBackends`; the client must not
 * keep an independent whitelist of backend ids.
 */

import {
  detectBrowserNativeLabel,
  formatBrowserNativeLabel,
} from "./browserNativeLabel";

export type SpeechMethodId = string;

export const DEFAULT_SPEECH_METHOD: SpeechMethodId = "browser-native";
export const YA_GROK_STREAMING_SPEECH_METHOD: SpeechMethodId = "ya-grok";
export const YA_GROK_BATCH_SPEECH_METHOD: SpeechMethodId = "ya-grok-batch";
export const XAI_DIRECT_STREAMING_SPEECH_METHOD: SpeechMethodId =
  "xai-grok-direct-streaming";
export const XAI_DIRECT_BATCH_SPEECH_METHOD: SpeechMethodId =
  "xai-grok-direct-batch";

const SERVER_BACKEND_PREFERENCE = ["ya-grok", "ya-deepgram"] as const;
const YA_GROK_BACKEND_ID = "ya-grok";

const COMPACT_SPEECH_METHOD_LABELS: Record<string, string> = {
  [DEFAULT_SPEECH_METHOD]: "Web",
  [YA_GROK_STREAMING_SPEECH_METHOD]: "Grok",
  [YA_GROK_BATCH_SPEECH_METHOD]: "Grok",
  [XAI_DIRECT_STREAMING_SPEECH_METHOD]: "Grok",
  [XAI_DIRECT_BATCH_SPEECH_METHOD]: "Grok",
  "ya-deepgram": "Deep",
  "ya-whisper": "Whsp",
  "ya-parakeet": "Para",
  "ya-nemo": "NeMo",
  "ya-granite": "Gran",
  "ya-qwen": "Qwen",
  "ya-dummy": "Test",
};

const SERVER_BACKEND_LABELS: Record<
  string,
  { label: string; description: string }
> = {
  "ya-grok": {
    label: "Grok STT through YA",
    description: "Browser streams PCM audio through YA to xAI.",
  },
  "ya-deepgram": {
    label: "Deepgram STT",
    description: "Deepgram speech-to-text through YA.",
  },
  "ya-whisper": {
    label: "Whisper STT",
    description: "Local Whisper speech-to-text through YA.",
  },
  "ya-parakeet": {
    label: "Parakeet STT",
    description: "Local Transformers Parakeet speech-to-text through YA.",
  },
  "ya-nemo": {
    label: "NeMo Parakeet STT",
    description: "Local NeMo Parakeet speech-to-text through YA.",
  },
  "ya-granite": {
    label: "Granite Speech STT",
    description:
      "Local IBM Granite Speech through YA: more accurate than Parakeet, slower per utterance.",
  },
  "ya-dummy": {
    label: "Dummy STT",
    description: "Test speech backend through YA.",
  },
  "ya-qwen": {
    label: "Qwen3 ASR STT",
    description:
      "Local Qwen3 ASR through YA; batch recognition with automatic GPU selection.",
  },
};

export interface SpeechMethodDescriptor {
  id: SpeechMethodId;
  label: string;
  description?: string;
  /** True if this method can run without a server-side backend. */
  clientSupported: boolean;
  /** True if this method requires a server-side backend. */
  serverRouted: boolean;
}

export interface SpeechMethodCapabilities {
  streaming?: boolean;
  smartTurn?: boolean;
}

export interface SpeechMethodAvailability {
  /** Browser-local xAI key configured, so direct Grok can run without YA key. */
  directXaiAvailable?: boolean;
  /** The current browser context exposes a usable Web Speech recognizer. */
  browserNativeAvailable?: boolean;
}

const DIRECT_XAI_STREAMING_METHOD: SpeechMethodDescriptor = {
  id: XAI_DIRECT_STREAMING_SPEECH_METHOD,
  label: "Grok STT direct",
  description: "Browser streams PCM audio directly to xAI.",
  clientSupported: true,
  serverRouted: false,
};

const DIRECT_XAI_STREAMING_CAPABILITIES: SpeechMethodCapabilities = {
  streaming: true,
  smartTurn: true,
};

function browserNativeAvailable(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: unknown })
        .webkitSpeechRecognition,
  );
}

function describeBrowserNative(userAgent?: string): SpeechMethodDescriptor {
  const label = detectBrowserNativeLabel(userAgent);
  return {
    id: "browser-native",
    label: formatBrowserNativeLabel(label),
    description: label.likelySupported
      ? "Uses the browser's speech recognition directly, not through YA."
      : "This browser is unlikely to support Web Speech recognition.",
    clientSupported: browserNativeAvailable() && label.likelySupported,
    serverRouted: false,
  };
}

export function isBrowserNativeSpeechAvailable(userAgent?: string): boolean {
  return describeBrowserNative(userAgent).clientSupported;
}

function normalizeBackendLabelPart(part: string): string {
  if (!part) return part;
  return `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`;
}

/** A stable, narrow label for the speech backend shown inside the mic chip. */
export function getCompactSpeechMethodLabel(methodId: SpeechMethodId): string {
  const knownLabel = COMPACT_SPEECH_METHOD_LABELS[methodId];
  if (knownLabel) return knownLabel;

  const backendName = methodId.trim().replace(/^ya-/, "").split(/[-_]+/)[0];
  if (!backendName) return "STT";
  return normalizeBackendLabelPart(backendName).slice(0, 5);
}

function formatServerBackendLabel(id: string): string {
  const trimmed = id.trim();
  const withoutYaPrefix = trimmed.startsWith("ya-")
    ? trimmed.slice("ya-".length)
    : trimmed;
  const formatted =
    withoutYaPrefix
      .split(/[-_]+/)
      .filter(Boolean)
      .map(normalizeBackendLabelPart)
      .join(" ") || trimmed;
  return trimmed.startsWith("ya-") ? `YA ${formatted}` : formatted;
}

function describeServerBackend(id: string): SpeechMethodDescriptor {
  const knownBackend = SERVER_BACKEND_LABELS[id];
  return {
    id,
    label: knownBackend?.label ?? formatServerBackendLabel(id),
    description:
      knownBackend?.description ?? "Server-routed transcription through YA.",
    clientSupported: true,
    serverRouted: true,
  };
}

export function isServerRoutedSpeechMethod(methodId: SpeechMethodId): boolean {
  return (
    methodId !== DEFAULT_SPEECH_METHOD &&
    methodId !== XAI_DIRECT_STREAMING_SPEECH_METHOD &&
    methodId !== XAI_DIRECT_BATCH_SPEECH_METHOD
  );
}

export function getServerBackendIdForSpeechMethod(
  methodId: SpeechMethodId,
): string {
  return methodId === YA_GROK_BATCH_SPEECH_METHOD
    ? YA_GROK_BACKEND_ID
    : methodId;
}

export function getSpeechMethodCapabilities(
  methodId: SpeechMethodId,
  serverCapabilities: Readonly<Record<string, SpeechMethodCapabilities>> = {},
): SpeechMethodCapabilities {
  if (methodId === XAI_DIRECT_STREAMING_SPEECH_METHOD) {
    return DIRECT_XAI_STREAMING_CAPABILITIES;
  }
  if (methodId === DEFAULT_SPEECH_METHOD) {
    return {};
  }
  if (
    methodId === XAI_DIRECT_BATCH_SPEECH_METHOD ||
    methodId === YA_GROK_BATCH_SPEECH_METHOD
  ) {
    return {};
  }
  return serverCapabilities[getServerBackendIdForSpeechMethod(methodId)] ?? {};
}

export interface SpeechMethodStreamingOptions {
  methodId: SpeechMethodId;
  serverCapabilities?: Readonly<Record<string, SpeechMethodCapabilities>>;
  relayTransport?: boolean;
  relayedServerSpeechAvailable?: boolean;
}

export function canSpeechMethodStream({
  methodId,
  serverCapabilities,
  relayTransport = false,
  relayedServerSpeechAvailable = false,
}: SpeechMethodStreamingOptions): boolean {
  if (methodId === DEFAULT_SPEECH_METHOD) {
    return false;
  }
  if (
    isServerRoutedSpeechMethod(methodId) &&
    relayTransport &&
    !relayedServerSpeechAvailable
  ) {
    return false;
  }
  if (methodId === YA_GROK_BATCH_SPEECH_METHOD) {
    return false;
  }
  return (
    getSpeechMethodCapabilities(methodId, serverCapabilities).streaming === true
  );
}

export function getOrderedServerSpeechBackends(
  serverBackends: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  const unique = serverBackends
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id !== DEFAULT_SPEECH_METHOD)
    .filter((id) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  const rank = (id: string) => {
    const index = SERVER_BACKEND_PREFERENCE.indexOf(
      id as (typeof SERVER_BACKEND_PREFERENCE)[number],
    );
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  return unique
    .map((id, index) => ({ id, index }))
    .sort((a, b) => rank(a.id) - rank(b.id) || a.index - b.index)
    .map(({ id }) => id);
}

function getAvailableSpeechMethodIds(
  serverBackends: readonly string[] = [],
  availability: SpeechMethodAvailability = {},
): SpeechMethodId[] {
  const orderedServerBackends = getOrderedServerSpeechBackends(serverBackends);
  const serverMethods = orderedServerBackends;
  return directXaiAvailable(orderedServerBackends, availability)
    ? [XAI_DIRECT_STREAMING_SPEECH_METHOD, ...serverMethods]
    : serverMethods;
}

function directXaiAvailable(
  orderedServerBackends: readonly string[],
  availability: SpeechMethodAvailability,
): boolean {
  return (
    availability.directXaiAvailable === true ||
    orderedServerBackends.includes(YA_GROK_BACKEND_ID)
  );
}

export function getPreferredSpeechMethod(
  serverBackends: readonly string[] = [],
  availability: SpeechMethodAvailability = {},
): SpeechMethodId | null {
  const orderedServerBackends = getOrderedServerSpeechBackends(serverBackends);
  if (directXaiAvailable(orderedServerBackends, availability)) {
    return XAI_DIRECT_STREAMING_SPEECH_METHOD;
  }
  if (orderedServerBackends[0]) return orderedServerBackends[0];
  return availability.browserNativeAvailable === false
    ? null
    : DEFAULT_SPEECH_METHOD;
}

export function resolveSpeechMethod(
  storedMethod: SpeechMethodId,
  serverBackends: readonly string[] | undefined,
  hasStoredMethod: boolean,
  availability: SpeechMethodAvailability = {},
): SpeechMethodId | null {
  if (serverBackends === undefined) {
    if (!hasStoredMethod) {
      return availability.browserNativeAvailable === false
        ? null
        : DEFAULT_SPEECH_METHOD;
    }
    if (
      storedMethod === DEFAULT_SPEECH_METHOD &&
      availability.browserNativeAvailable === false
    ) {
      return null;
    }
    return storedMethod;
  }

  const activeServerBackends = getOrderedServerSpeechBackends(serverBackends);
  if (!hasStoredMethod) {
    return getPreferredSpeechMethod(activeServerBackends, availability);
  }

  if (storedMethod === DEFAULT_SPEECH_METHOD) {
    return availability.browserNativeAvailable === false
      ? null
      : DEFAULT_SPEECH_METHOD;
  }

  if (storedMethod === XAI_DIRECT_STREAMING_SPEECH_METHOD) {
    return directXaiAvailable(activeServerBackends, availability)
      ? storedMethod
      : null;
  }

  if (storedMethod === XAI_DIRECT_BATCH_SPEECH_METHOD) {
    return directXaiAvailable(activeServerBackends, availability)
      ? XAI_DIRECT_STREAMING_SPEECH_METHOD
      : null;
  }

  if (storedMethod === YA_GROK_BATCH_SPEECH_METHOD) {
    return activeServerBackends.includes(YA_GROK_BACKEND_ID)
      ? getPreferredSpeechMethod(activeServerBackends, availability)
      : null;
  }

  return getAvailableSpeechMethodIds(
    activeServerBackends,
    availability,
  ).includes(storedMethod)
    ? storedMethod
    : null;
}

/**
 * Build the STT backend list from what the server advertises plus
 * the local browser-native option. Direct xAI methods appear when
 * the server advertises Grok STT or the browser has its own xAI key.
 * Other server-routed methods still come only from `/api/version`.
 */
export function getSpeechMethods(
  serverBackends: readonly string[] = [],
  userAgent?: string,
  availability: SpeechMethodAvailability = {},
): SpeechMethodDescriptor[] {
  const orderedServerBackends = getOrderedServerSpeechBackends(serverBackends);
  const serverMethods = orderedServerBackends.map(describeServerBackend);
  const directMethods = [DIRECT_XAI_STREAMING_METHOD];
  return directXaiAvailable(orderedServerBackends, availability)
    ? [...directMethods, ...serverMethods, describeBrowserNative(userAgent)]
    : [...serverMethods, describeBrowserNative(userAgent)];
}

export function isSpeechMethodId(value: string): value is SpeechMethodId {
  return value.trim().length > 0;
}
