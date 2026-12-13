import { SPEECH_CAPTURE_SAMPLE_RATE } from "./sharedMicCapture";

const STREAM_CHUNK_MS = 100;
const STREAM_CHUNK_SAMPLES = Math.round(
  (SPEECH_CAPTURE_SAMPLE_RATE * STREAM_CHUNK_MS) / 1000,
);
const PCM_FRAME_POOL_SIZE = 16;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export interface Pcm16Frame {
  readonly view: Int16Array;
  readonly dataView: DataView;
  samples: number;
}

function createPcm16Frame(): Pcm16Frame {
  const buffer = new ArrayBuffer(
    STREAM_CHUNK_SAMPLES * Int16Array.BYTES_PER_ELEMENT,
  );
  return {
    view: new Int16Array(buffer),
    dataView: new DataView(buffer),
    samples: 0,
  };
}

export function pcm16FramePayload(frame: Pcm16Frame): ArrayBufferView {
  return frame.samples === frame.view.length
    ? frame.view
    : frame.view.subarray(0, frame.samples);
}

/**
 * Packs streaming Float32 audio into fixed-size 100 ms 16 kHz PCM16 frames
 * without allocating per audio callback.
 */
export class Pcm16Chunker {
  private readonly available: Pcm16Frame[] = Array.from(
    { length: PCM_FRAME_POOL_SIZE },
    () => createPcm16Frame(),
  );
  private current = createPcm16Frame();
  private offset = 0;

  constructor(private readonly onFrame: (frame: Pcm16Frame) => void) {}

  release(frame: Pcm16Frame): void {
    frame.samples = 0;
    this.available.push(frame);
  }

  flush(): void {
    if (this.offset === 0) return;
    const frame = this.current;
    frame.samples = this.offset;
    this.current = this.available.pop() ?? createPcm16Frame();
    this.offset = 0;
    this.onFrame(frame);
  }

  writeFloatSamples(samples: Float32Array, sampleRate: number): void {
    if (samples.length === 0) return;
    const ratio =
      Number.isFinite(sampleRate) && sampleRate > 0
        ? sampleRate / SPEECH_CAPTURE_SAMPLE_RATE
        : 1;
    const outputLength = Math.max(1, Math.round(samples.length / ratio));

    for (let i = 0; i < outputLength; i += 1) {
      const start = Math.min(samples.length - 1, Math.floor(i * ratio));
      // Span at least one input sample. When the context runs below the target
      // rate (ratio < 1) the naive window can be empty and would otherwise
      // write silence for a slice of output samples, attenuating capture.
      const end = Math.max(
        start + 1,
        Math.min(samples.length, Math.floor((i + 1) * ratio)),
      );
      let sum = 0;
      for (let j = start; j < end; j += 1) {
        sum += samples[j] ?? 0;
      }
      this.writeSample(sum / (end - start));
    }
  }

  private writeSample(sample: number): void {
    const clamped = Math.max(-1, Math.min(1, sample));
    const pcm = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    if (IS_LITTLE_ENDIAN) {
      this.current.view[this.offset] = pcm;
    } else {
      this.current.dataView.setInt16(this.offset * 2, pcm, true);
    }
    this.offset += 1;
    if (this.offset === STREAM_CHUNK_SAMPLES) {
      this.flush();
    }
  }
}
