// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SPEECH_MIC_MUTED_MESSAGE,
  startSpeechWaveformMonitor,
  watchSpeechStreamMuted,
} from "../speechProviders/sharedMicCapture";

describe("speech waveform monitor", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forwards microphone samples and disconnects its silent audio graph", async () => {
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const processor = {
      onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    const gain = {
      gain: { value: 1 },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    const closeContext = vi.fn(async () => undefined);

    class FakeAudioContext {
      destination = {};
      createMediaStreamSource = vi.fn(() => source);
      createScriptProcessor = vi.fn(() => processor);
      createGain = vi.fn(() => gain);
      resume = vi.fn(async () => undefined);
      close = closeContext;
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);

    const onSamples = vi.fn();
    const stop = startSpeechWaveformMonitor({} as MediaStream, onSamples);
    const samples = Float32Array.from([0.1, -0.2]);

    await vi.waitFor(() => expect(processor.onaudioprocess).not.toBeNull());
    processor.onaudioprocess?.({
      inputBuffer: {
        getChannelData: () => samples,
      },
    } as unknown as AudioProcessingEvent);

    expect(onSamples).toHaveBeenCalledWith(samples);
    stop();
    expect(processor.onaudioprocess).toBeNull();
    expect(processor.disconnect).toHaveBeenCalled();
    expect(source.disconnect).toHaveBeenCalled();
    expect(gain.disconnect).toHaveBeenCalled();
    expect(closeContext).toHaveBeenCalled();
  });

  it("does not break capture when the optional audio monitor cannot start", () => {
    vi.stubGlobal(
      "AudioContext",
      class FailingAudioContext {
        constructor() {
          throw new Error("audio context limit reached");
        }
      },
    );

    expect(() =>
      startSpeechWaveformMonitor({} as MediaStream, vi.fn()),
    ).not.toThrow();
  });
});

function createFakeAudioTrack(muted: boolean) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    readyState: "live",
    muted,
    addEventListener(type: string, cb: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb);
    },
    emit(type: "mute" | "unmute") {
      for (const cb of listeners.get(type) ?? []) cb();
    },
  };
}

describe("watchSpeechStreamMuted", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("warns after the grace period when a track stays muted, and clears on unmute", () => {
    vi.useFakeTimers();
    const track = createFakeAudioTrack(true);
    const stream = {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream;
    const onMuted = vi.fn();
    const onUnmuted = vi.fn();

    const stop = watchSpeechStreamMuted(stream, {
      onMuted,
      onUnmuted,
      graceMs: 1000,
    });

    vi.advanceTimersByTime(999);
    expect(onMuted).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onMuted).toHaveBeenCalledWith(SPEECH_MIC_MUTED_MESSAGE);
    expect(onUnmuted).not.toHaveBeenCalled();

    track.muted = false;
    track.emit("unmute");
    expect(onUnmuted).toHaveBeenCalledTimes(1);

    stop();
  });

  it("does not warn when a track unmutes before the grace period elapses", () => {
    vi.useFakeTimers();
    const track = createFakeAudioTrack(true);
    const stream = {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream;
    const onMuted = vi.fn();

    const stop = watchSpeechStreamMuted(stream, { onMuted, graceMs: 1000 });
    vi.advanceTimersByTime(500);
    track.muted = false;
    track.emit("unmute");
    vi.advanceTimersByTime(1000);

    expect(onMuted).not.toHaveBeenCalled();
    stop();
  });
});
