import type { SpeechTurnCommand, SpeechWordTimestamp } from "./SpeechProvider";
import {
  getTrailingTranscriptCommand,
  getWordText,
  normalizeSpeechCommandWord,
  stripTrailingCommandWord,
} from "./speechCommands";
import { getWordEnd, getWordStart } from "./yaServerTranscriptSpans";

const SMART_TURN_COMMAND_PAUSE_SECONDS = 0.3;

interface SmartTurnDecision {
  command: SpeechTurnCommand;
  transcript: string;
  recognizedCommand: boolean;
}

export interface PendingSmartTurnCommand {
  command: SpeechTurnCommand;
  recognizedCommand: boolean;
}

function getPauseBeforeFinalWordSeconds(
  words: SpeechWordTimestamp[],
): number | null {
  if (words.length <= 1) return Number.POSITIVE_INFINITY;
  const last = words.at(-1);
  const previous = words.at(-2);
  const lastStart = getWordStart(last);
  const previousEnd = getWordEnd(previous);
  if (lastStart === null || previousEnd === null) return null;
  return lastStart - previousEnd;
}

export function decideSmartTurn(
  transcript: string,
  words: SpeechWordTimestamp[] | undefined,
): SmartTurnDecision {
  const trimmed = transcript.trim();
  const finalWord = words?.at(-1);
  const wordCommand = normalizeSpeechCommandWord(getWordText(finalWord));
  const transcriptCommand = getTrailingTranscriptCommand(trimmed);
  const command = wordCommand ?? transcriptCommand;
  const pauseSeconds =
    wordCommand && words ? getPauseBeforeFinalWordSeconds(words) : null;
  // `wait` holds the send eagerly: it skips the pause gate that distinguishes a
  // spoken `send`/`cancel` command from dictation, because a missed `wait`
  // prematurely submits the turn (the disruptive failure) while a missed
  // `send`/`cancel` only fails to act. The cost is that a sentence legitimately
  // ending in "wait" also holds — which is why `wait` stays in the draft (it is
  // not stripped below), making that case a one-click manual send with nothing
  // lost.
  const commandIsAllowed =
    command !== null &&
    (command === "wait" ||
      pauseSeconds === null ||
      pauseSeconds > SMART_TURN_COMMAND_PAUSE_SECONDS);

  if (command && commandIsAllowed) {
    return {
      command,
      recognizedCommand: true,
      // `cancel` clears the owned chunk; `send` is stripped (the turn submits
      // without it); `wait` is left in the draft for a low-friction manual send.
      transcript:
        command === "cancel"
          ? ""
          : command === "send"
            ? stripTrailingCommandWord(trimmed, command)
            : trimmed,
    };
  }
  return { command: "send", transcript: trimmed, recognizedCommand: false };
}
