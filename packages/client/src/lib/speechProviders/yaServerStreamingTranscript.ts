import { appendSpeechTranscript } from "../speechRecognition";
import type {
  SpeechProviderOptions,
  SpeechProviderState,
  SpeechTranscriptionContext,
  SpeechTranscriptionResultMetadata,
  SpeechWordTimestamp,
} from "./SpeechProvider";
import { stripTrailingCommandWord } from "./speechCommands";
import type { PendingSmartTurnCommand } from "./yaServerSmartTurn";
import {
  type SpeechWsMessage,
  withSpeechContextMetadata,
} from "./yaServerSpeechTransport";
import {
  getTranscriptAfterAudioTime,
  STREAMING_AUDIO_SPAN_EPSILON_SECONDS,
  type StreamingTranscriptSpan,
} from "./yaServerTranscriptSpans";

interface PendingStreamingFinalPartial {
  transcript: string;
  span: StreamingTranscriptSpan | null;
  groupStart: number | null;
  replaceGroup: boolean;
  words?: SpeechWordTimestamp[];
}

interface StreamingCommittedGroup {
  groupStart: number;
  text: string;
  audioEnd: number | null;
}

interface StreamingCommitOptions {
  span?: StreamingTranscriptSpan | null;
  groupStart?: number | null;
  replaceGroup?: boolean;
  words?: SpeechWordTimestamp[];
}

/**
 * The transcript of one streaming dictation: the current preview, the text
 * already delivered to the composer, and the audio spans that text covers.
 * It decides which part of each server result is new and delivers only that.
 * The provider owns the socket, capture and turn lifecycle around it.
 */
export class YaServerStreamingTranscript {
  streamingContext: SpeechTranscriptionContext | undefined;
  private readonly options: Pick<
    SpeechProviderOptions,
    "onInterimResult" | "onResult"
  >;
  private readonly setState: (patch: Partial<SpeechProviderState>) => void;
  private streamingCommittedTranscript = "";
  private streamingCommittedAudioEnd: number | null = null;
  private streamingCommittedGroups: StreamingCommittedGroup[] = [];
  private streamingCurrentPreviewTranscript = "";
  private pendingStreamingFinalPartials: PendingStreamingFinalPartial[] = [];

  constructor(
    options: Pick<SpeechProviderOptions, "onInterimResult" | "onResult">,
    setState: (patch: Partial<SpeechProviderState>) => void,
  ) {
    this.options = options;
    this.setState = setState;
  }

  reset(): void {
    this.streamingCommittedTranscript = "";
    this.streamingCommittedAudioEnd = null;
    this.streamingCommittedGroups = [];
    this.streamingCurrentPreviewTranscript = "";
    this.pendingStreamingFinalPartials = [];
  }

  discardStreamingFinalPartials(): void {
    this.pendingStreamingFinalPartials = [];
  }

  /** Drop span bookkeeping on teardown; delivered text stays delivered. */
  discardUnfinishedTurn(): void {
    this.streamingCommittedGroups = [];
    this.pendingStreamingFinalPartials = [];
  }

  /** Deliver the server's closing message, or what stands in for its text. */
  commitStreamingFinal(
    message: SpeechWsMessage,
    pendingSmartTurn: PendingSmartTurnCommand | undefined,
  ): void {
    const smartTurnCommand = pendingSmartTurn?.command;
    const pendingFinalPartials = this.pendingStreamingFinalPartials;
    this.pendingStreamingFinalPartials = [];
    const metadata: SpeechTranscriptionResultMetadata | undefined =
      message.transcriptionId || smartTurnCommand ? {} : undefined;
    if (metadata && message.transcriptionId) {
      metadata.transcriptionId = message.transcriptionId;
    }
    if (metadata && smartTurnCommand) {
      metadata.smartTurnCommand = smartTurnCommand;
      // An automatic endpoint send (no spoken command) is held by a composer
      // when the user has typed mid-dictation; mark it so the composer can
      // tell it apart from an explicit spoken `send`.
      if (smartTurnCommand === "send" && !pendingSmartTurn?.recognizedCommand) {
        metadata.smartTurnAutoSend = true;
      }
    }
    const resultMetadata = withSpeechContextMetadata(
      metadata,
      this.streamingContext,
    );
    // The server's final text can be empty when the end-of-utterance
    // speechFinal races past our stop request, or a hallucinated near-silence
    // token when little audio was captured. A non-empty final may also
    // include text already delivered as `is_final`; commit only the
    // uncommitted tail so manual stop can wait for transcript.done without
    // duplicating prior chunks.
    let finalText = (message.text ?? "").trim();
    // Only `send` is stripped (the turn submits without it); `wait` stays in
    // the draft for a one-click manual send. See decideSmartTurn.
    if (
      finalText &&
      pendingSmartTurn?.recognizedCommand &&
      smartTurnCommand === "send"
    ) {
      finalText = stripTrailingCommandWord(finalText, smartTurnCommand);
    }
    let committed = false;
    let metadataApplied = false;
    if (finalText) {
      committed = this.commitStreamingTranscript(
        this.getUncommittedStreamingFinalText(
          finalText,
          pendingSmartTurn?.recognizedCommand === false,
        ),
        resultMetadata,
      );
      metadataApplied = committed;
    } else if (pendingFinalPartials.length > 0) {
      pendingFinalPartials.forEach((partial, index) => {
        const last = index === pendingFinalPartials.length - 1;
        let transcript = partial.transcript;
        if (
          last &&
          pendingSmartTurn?.recognizedCommand &&
          smartTurnCommand === "send"
        ) {
          transcript = stripTrailingCommandWord(transcript, smartTurnCommand);
        }
        const partialMetadata = last ? metadata : undefined;
        const partialCommitted = this.commitStreamingTranscript(
          transcript,
          withSpeechContextMetadata(partialMetadata, this.streamingContext),
          {
            span: partial.span,
            groupStart: partial.groupStart,
            replaceGroup: partial.replaceGroup,
            words: partial.words,
          },
        );
        committed = partialCommitted || committed;
        if (partialMetadata) metadataApplied = partialCommitted;
      });
    } else {
      committed = this.commitStreamingTranscript(
        this.streamingCurrentPreviewTranscript,
        resultMetadata,
      );
      metadataApplied = committed;
    }
    if (!metadataApplied && resultMetadata) {
      this.options.onResult?.("", resultMetadata);
    }
  }

  /** Deliver the preview after a failure; true if the turn has any text. */
  salvageStreamingPreview(): boolean {
    const salvaged = this.commitStreamingTranscript(
      this.getUncommittedStreamingPreviewText(
        this.streamingCurrentPreviewTranscript,
      ),
    );
    return salvaged || this.streamingCommittedTranscript !== "";
  }

  setStreamingPreview(transcript: string): void {
    const preview = transcript.trim();
    this.streamingCurrentPreviewTranscript = preview;
    this.setState({ interimTranscript: preview });
    this.options.onInterimResult?.(preview);
  }

  rememberStreamingFinalPartial(
    transcript: string,
    span: StreamingTranscriptSpan | null,
    groupStart: number | null,
    replaceGroup: boolean,
    words?: SpeechWordTimestamp[],
  ): void {
    const trimmed = transcript.trim();
    if (!trimmed) return;
    this.pendingStreamingFinalPartials.push({
      transcript: trimmed,
      span,
      groupStart,
      replaceGroup,
      words,
    });
  }

  private getUncommittedStreamingFinalText(
    finalText: string,
    commitNonPrefix: boolean,
  ): string {
    const latest = finalText.trim();
    const committed = this.streamingCommittedTranscript.trim();
    if (!latest || !committed) return latest;
    if (latest === committed) return "";
    if (latest.startsWith(committed))
      return latest.slice(committed.length).trim();
    return commitNonPrefix ? latest : "";
  }

  private getUncommittedStreamingPreviewText(previewText: string): string {
    const latest = previewText.trim();
    const committed = this.streamingCommittedTranscript.trim();
    if (!latest || !committed) return latest;
    if (latest === committed) return "";
    if (latest.startsWith(committed))
      return latest.slice(committed.length).trim();
    return latest;
  }

  clearStreamingPreview(): void {
    this.streamingCurrentPreviewTranscript = "";
    this.setState({ interimTranscript: "" });
    this.options.onInterimResult?.("");
  }

  private getLatestCommittedGroup(
    groupStart: number | null | undefined,
  ): StreamingCommittedGroup | null {
    const index = this.getCommittedGroupIndex(groupStart);
    return index >= 0 && index === this.streamingCommittedGroups.length - 1
      ? this.streamingCommittedGroups[index]!
      : null;
  }

  private getCommittedGroupIndex(
    groupStart: number | null | undefined,
  ): number {
    if (groupStart === null || groupStart === undefined) return -1;
    return this.streamingCommittedGroups.findIndex(
      (group) =>
        Math.abs(group.groupStart - groupStart) <=
        STREAMING_AUDIO_SPAN_EPSILON_SECONDS,
    );
  }

  private getCommittedGroupTextFrom(index: number): string {
    return this.streamingCommittedGroups
      .slice(index)
      .reduce(
        (transcript, group) =>
          appendSpeechTranscript(transcript, group.text.trim()),
        "",
      );
  }

  private recomputeCommittedAudioEnd(): number | null {
    let latest: number | null = null;
    for (const group of this.streamingCommittedGroups) {
      if (group.audioEnd === null) continue;
      if (latest === null || group.audioEnd > latest) latest = group.audioEnd;
    }
    return latest;
  }

  private appendStreamingCommittedGroup(
    latest: string,
    span: StreamingTranscriptSpan | null,
    groupStart: number | null,
  ): void {
    const audioEnd = span?.end ?? null;
    const group = this.getLatestCommittedGroup(groupStart);
    if (group) {
      group.text = appendSpeechTranscript(group.text, latest);
      if (
        audioEnd !== null &&
        (group.audioEnd === null || audioEnd > group.audioEnd)
      ) {
        group.audioEnd = audioEnd;
      }
    } else if (groupStart !== null) {
      this.streamingCommittedGroups.push({
        groupStart,
        text: latest,
        audioEnd,
      });
    }
    if (
      audioEnd !== null &&
      (this.streamingCommittedAudioEnd === null ||
        audioEnd > this.streamingCommittedAudioEnd)
    ) {
      this.streamingCommittedAudioEnd = audioEnd;
    }
  }

  private replaceStreamingCommittedGroup(
    groupIndex: number,
    nextText: string,
    span: StreamingTranscriptSpan | null,
  ): number {
    const group = this.streamingCommittedGroups[groupIndex];
    if (!group) return 0;
    const previousText = this.getCommittedGroupTextFrom(groupIndex);
    const previousAudioEnd = this.streamingCommittedGroups
      .slice(groupIndex)
      .reduce<number | null>((latest, committedGroup) => {
        if (committedGroup.audioEnd === null) return latest;
        return latest === null || committedGroup.audioEnd > latest
          ? committedGroup.audioEnd
          : latest;
      }, null);
    this.streamingCommittedGroups.splice(
      groupIndex,
      this.streamingCommittedGroups.length - groupIndex,
      {
        groupStart: group.groupStart,
        text: nextText,
        audioEnd: span?.end ?? previousAudioEnd,
      },
    );
    if (
      previousText &&
      this.streamingCommittedTranscript.endsWith(previousText)
    ) {
      const before = this.streamingCommittedTranscript
        .slice(0, -previousText.length)
        .trimEnd();
      this.streamingCommittedTranscript = appendSpeechTranscript(
        before,
        nextText,
      );
    } else {
      this.streamingCommittedTranscript = appendSpeechTranscript(
        this.streamingCommittedTranscript,
        nextText,
      );
    }
    this.streamingCommittedAudioEnd = this.recomputeCommittedAudioEnd();
    return previousText.length;
  }

  commitStreamingTranscript(
    transcript: string,
    metadata?: SpeechTranscriptionResultMetadata,
    options: StreamingCommitOptions = {},
  ): boolean {
    let latest = transcript.trim();
    const span = options.span ?? null;
    const groupStart = options.groupStart ?? span?.start ?? null;
    const group = this.getLatestCommittedGroup(groupStart);
    const groupIndex = this.getCommittedGroupIndex(groupStart);

    if (options.replaceGroup === true && group && group.text.trim()) {
      if (!latest) return false;
      const previousText = group.text.trim();
      if (latest === previousText) {
        this.setState({ interimTranscript: "" });
        this.options.onInterimResult?.("");
        this.streamingCurrentPreviewTranscript = "";
        if (metadata) {
          this.options.onResult?.("", metadata);
          return true;
        }
        return false;
      }
      const replacePreviousTranscriptChars =
        this.replaceStreamingCommittedGroup(groupIndex, latest, span);
      this.setState({ interimTranscript: "" });
      this.options.onInterimResult?.("");
      this.streamingCurrentPreviewTranscript = "";
      this.options.onResult?.(
        latest,
        withSpeechContextMetadata(
          {
            ...metadata,
            replacePreviousTranscriptChars,
          },
          this.streamingContext,
        ),
      );
      return true;
    }

    if (
      options.replaceGroup === true &&
      groupIndex >= 0 &&
      groupIndex < this.streamingCommittedGroups.length - 1
    ) {
      if (!latest) return false;
      const previousText = this.getCommittedGroupTextFrom(groupIndex);
      if (previousText && !latest.startsWith(previousText)) {
        const replacePreviousTranscriptChars =
          this.replaceStreamingCommittedGroup(groupIndex, latest, span);
        this.setState({ interimTranscript: "" });
        this.options.onInterimResult?.("");
        this.streamingCurrentPreviewTranscript = "";
        this.options.onResult?.(
          latest,
          withSpeechContextMetadata(
            {
              ...metadata,
              replacePreviousTranscriptChars,
            },
            this.streamingContext,
          ),
        );
        return true;
      }
    }

    const committedAudioEnd =
      group?.audioEnd ?? this.streamingCommittedAudioEnd;
    if (
      span &&
      committedAudioEnd !== null &&
      span.start < committedAudioEnd - STREAMING_AUDIO_SPAN_EPSILON_SECONDS
    ) {
      const tail = getTranscriptAfterAudioTime(
        options.words,
        committedAudioEnd,
      );
      if (tail !== null) {
        latest = tail.trim();
      } else if (
        span.end <=
        committedAudioEnd + STREAMING_AUDIO_SPAN_EPSILON_SECONDS
      ) {
        latest = "";
      }
    }

    if (!latest) return false;

    this.setState({ interimTranscript: "" });
    this.options.onInterimResult?.("");
    this.streamingCommittedTranscript = appendSpeechTranscript(
      this.streamingCommittedTranscript,
      latest,
    );
    this.appendStreamingCommittedGroup(latest, span, groupStart);
    this.streamingCurrentPreviewTranscript = "";
    this.options.onResult?.(
      latest,
      withSpeechContextMetadata(metadata, this.streamingContext),
    );
    return true;
  }
}
