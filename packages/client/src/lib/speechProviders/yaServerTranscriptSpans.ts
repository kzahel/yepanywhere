import { appendSpeechTranscript } from "../speechRecognition";
import type { SpeechWordTimestamp } from "./SpeechProvider";
import { getWordText } from "./speechCommands";
import type { SpeechWsMessage } from "./yaServerSpeechTransport";

export const STREAMING_AUDIO_SPAN_EPSILON_SECONDS = 0.02;

export interface StreamingTranscriptSpan {
  start: number;
  end: number;
}

export function getWordStart(
  word: SpeechWordTimestamp | undefined,
): number | null {
  return typeof word?.start === "number" && Number.isFinite(word.start)
    ? word.start
    : null;
}

export function getWordEnd(
  word: SpeechWordTimestamp | undefined,
): number | null {
  if (!word) return null;
  if (typeof word.end === "number" && Number.isFinite(word.end)) {
    return word.end;
  }
  if (
    typeof word.start === "number" &&
    Number.isFinite(word.start) &&
    typeof word.duration === "number" &&
    Number.isFinite(word.duration)
  ) {
    return word.start + word.duration;
  }
  return null;
}

function getMessageWindowSpan(
  message: SpeechWsMessage,
): StreamingTranscriptSpan | null {
  if (
    typeof message.start === "number" &&
    Number.isFinite(message.start) &&
    typeof message.duration === "number" &&
    Number.isFinite(message.duration) &&
    message.duration >= 0
  ) {
    return {
      start: message.start,
      end: message.start + message.duration,
    };
  }

  return null;
}

function getWordTimestampSpan(
  words: readonly SpeechWordTimestamp[],
): StreamingTranscriptSpan | null {
  const firstStart = getWordStart(words[0]);
  const lastEnd = getWordEnd(words.at(-1));
  if (firstStart === null || lastEnd === null || lastEnd < firstStart) {
    return null;
  }
  return { start: firstStart, end: lastEnd };
}

export function getStreamingMessageSpan(
  message: SpeechWsMessage,
): StreamingTranscriptSpan | null {
  return (
    getWordTimestampSpan(message.words ?? []) ?? getMessageWindowSpan(message)
  );
}

export function getStreamingMessageGroupStart(
  message: SpeechWsMessage,
): number | null {
  if (typeof message.start === "number" && Number.isFinite(message.start)) {
    return message.start;
  }
  return getWordTimestampSpan(message.words ?? [])?.start ?? null;
}

function getTranscriptFromWords(words: readonly SpeechWordTimestamp[]): string {
  return words.reduce(
    (transcript, word) => appendSpeechTranscript(transcript, getWordText(word)),
    "",
  );
}

export function getTranscriptAfterAudioTime(
  words: readonly SpeechWordTimestamp[] | undefined,
  audioTimeSeconds: number,
): string | null {
  if (!words?.length) return null;
  const tailWords = words.filter((word) => {
    const start = getWordStart(word);
    if (start !== null) {
      return start >= audioTimeSeconds - STREAMING_AUDIO_SPAN_EPSILON_SECONDS;
    }
    const end = getWordEnd(word);
    return (
      end !== null &&
      end > audioTimeSeconds + STREAMING_AUDIO_SPAN_EPSILON_SECONDS
    );
  });
  return getTranscriptFromWords(tailWords);
}
