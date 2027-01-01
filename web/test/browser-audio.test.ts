/* eslint-disable max-classes-per-file -- The Web Audio fakes form one cohesive test harness. */
import { describe, expect, it, vi } from "vitest";

import { BrowserInterviewAudio } from "@/lib/browser-audio";
import type {
  AudioGain,
  AudioGraphNode,
  CaptureNode,
  CaptureStream,
  CaptureTrack,
  InterviewAudioContext,
  InterviewAudioPlatform,
  PlaybackSource,
} from "@/lib/audio-platform";

class FakeNode implements AudioGraphNode {
  connect = vi.fn((destination: AudioGraphNode) => destination);
  disconnect = vi.fn();
}

class FakeSource extends FakeNode implements PlaybackSource {
  buffer: PlaybackSource["buffer"] = null;
  onended: PlaybackSource["onended"] = null;
  start = vi.fn<PlaybackSource["start"]>();
  stop = vi.fn();
  finish() {
    this.onended?.(new Event("ended"));
  }
}

class FakeTrack implements CaptureTrack {
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  onended: CaptureTrack["onended"] = null;
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  end() {
    this.readyState = "ended";
    this.onended?.(new Event("ended"));
  }
}

class FakeCapture extends FakeNode implements CaptureNode {
  port: CaptureNode["port"] = { onmessage: null };
  emit(level: number) {
    this.port.onmessage?.(
      new MessageEvent("message", { data: { pcm: new ArrayBuffer(2), level } }),
    );
  }
}

function audioHarness() {
  let now = 100;
  const track = new FakeTrack();
  const source = new FakeSource();
  const capture = new FakeCapture();
  const gain: AudioGain = Object.assign(new FakeNode(), { gain: { value: 1 } });

  const stream: CaptureStream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
    createSource: () => new FakeNode(),
  };

  const acquireMedia = vi.fn<InterviewAudioContext["acquireMedia"]>().mockResolvedValue(stream);

  const context = {
    currentTime: 0,
    destination: new FakeNode(),
    audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
    resume: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    createGain: () => gain,
    createBuffer: (_channels, length, rate) => ({
      duration: length / rate,
      getChannelData: () => new Float32Array(length),
    }),
    createBufferSource: () => source,
    acquireMedia,
    createCaptureNode: () => capture,
  } satisfies InterviewAudioContext;

  const platform: InterviewAudioPlatform = { createContext: () => context, now: () => now };
  const onAnswerFinished = vi.fn();
  const onAnswerStartedChange = vi.fn();
  const onCaptureUnavailable = vi.fn();
  const send = vi.fn();

  const audio = new BrowserInterviewAudio(
    {
      onCaptureUnavailable,
      onLevel: vi.fn(),
      onAnswerFinished,
      onAnswerStartedChange,
      onSpeakingChange: vi.fn(),
    },
    platform,
  );

  return {
    audio,
    track,
    source,
    capture,
    gain,
    stream,
    context,
    acquireMedia,
    onAnswerFinished,
    onAnswerStartedChange,
    onCaptureUnavailable,
    send,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

async function startedAudio() {
  const harness = audioHarness();
  await harness.audio.start(harness.send);

  return harness;
}

describe("BrowserInterviewAudio microphone gating", () => {
  it("enables capture only during the listening state", async () => {
    const { audio, track } = await startedAudio();
    audio.setListening(false);
    expect(track.enabled).toBe(false);
    audio.setListening(true);
    expect(track.enabled).toBe(true);
    audio.setListening(false);
    expect(track.enabled).toBe(false);
  });

  it("does not open an audio turn until speech is detected", async () => {
    const { audio, capture, send } = await startedAudio();
    audio.setListening(true);
    capture.emit(0);
    expect(send).not.toHaveBeenCalled();
    capture.emit(0.03);
    capture.emit(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps the microphone disabled while muted", async () => {
    const { audio, track } = await startedAudio();
    audio.setListening(true);
    audio.setMuted(true);
    expect(track.enabled).toBe(false);
    audio.setMuted(false);
    expect(track.enabled).toBe(true);
  });

  it("does not submit stale speech after a long mute boundary", async () => {
    const { audio, capture, advance, onAnswerFinished } = await startedAudio();
    audio.setListening(true);
    capture.emit(0.03);
    audio.setMuted(true);
    advance(10_000);
    audio.setMuted(false);
    capture.emit(0);
    expect(onAnswerFinished).not.toHaveBeenCalled();
  });

  it("opens the fallback path when an active microphone track ends", async () => {
    const { onCaptureUnavailable, track } = await startedAudio();
    track.end();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(onCaptureUnavailable).toHaveBeenCalledOnce();
  });

  it("waits for queued examiner audio to finish before enabling the microphone", async () => {
    const { audio, track, source } = await startedAudio();
    await audio.playPcm16(new ArrayBuffer(2));
    audio.setListening(true);
    expect(track.enabled).toBe(false);
    source.finish();
    expect(track.enabled).toBe(true);
  });

  it("schedules a burst of examiner frames in arrival order after playback resumes", async () => {
    const { audio, source, context } = await startedAudio();
    const resumed = Promise.withResolvers<void>();
    context.resume.mockReturnValueOnce(resumed.promise);
    const first = audio.playPcm16(new ArrayBuffer(48_000));
    const second = audio.playPcm16(new ArrayBuffer(24_000));

    expect(source.start).not.toHaveBeenCalled();
    resumed.resolve();
    await Promise.all([first, second]);

    // One second of 24 kHz mono PCM16 must play before the second frame starts.
    expect(source.start).toHaveBeenCalledTimes(2);
    const [[firstStart], [secondStart]] = source.start.mock.calls;
    expect(secondStart - firstStart).toBeCloseTo(1);
  });

  it("drops a Blob that finishes decoding after the next response starts", async () => {
    const { audio, source } = await startedAudio();
    const pending = Promise.withResolvers<ArrayBuffer>();
    const frame = new Blob([new ArrayBuffer(48_000)]);
    vi.spyOn(frame, "arrayBuffer").mockReturnValueOnce(pending.promise);
    const oldFrame = audio.playPcm16(frame);
    audio.interruptPlayback();
    await audio.playPcm16(new ArrayBuffer(24_000));

    pending.resolve(new ArrayBuffer(48_000));
    await oldFrame;
    expect(source.start).toHaveBeenCalledOnce();
    expect(source.buffer?.duration).toBe(0.5);
  });

  it("ignores a failed Blob read only after its response was interrupted", async () => {
    const { audio } = await startedAudio();
    const frame = new Blob();
    vi.spyOn(frame, "arrayBuffer").mockRejectedValue(new Error("Read failed"));
    const oldFrame = audio.playPcm16(frame);
    audio.interruptPlayback();

    await expect(oldFrame).resolves.toBeUndefined();
    await expect(audio.playPcm16(frame)).rejects.toThrow("Read failed");
  });

  it("discards interrupted audio without clearing frames from the next turn", async () => {
    const { audio, source, context } = await startedAudio();
    const interrupted = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    context.resume.mockReturnValueOnce(interrupted.promise).mockReturnValueOnce(current.promise);
    const oldFrame = audio.playPcm16(new ArrayBuffer(48_000));
    audio.interruptPlayback();
    const nextFrame = audio.playPcm16(new ArrayBuffer(24_000));

    interrupted.resolve();
    await oldFrame;
    expect(source.start).not.toHaveBeenCalled();

    current.resolve();
    await nextFrame;
    expect(source.start).toHaveBeenCalledOnce();
    expect(source.buffer?.duration).toBe(0.5);
  });

  it("commits an answer after five seconds of silence", async () => {
    const { audio, capture, advance, onAnswerFinished, track } = await startedAudio();
    audio.setListening(true);
    capture.emit(0.03);
    advance(4_900);
    capture.emit(0);
    expect(track.enabled).toBe(true);
    expect(onAnswerFinished).not.toHaveBeenCalled();
    advance(200);
    capture.emit(0);
    expect(track.enabled).toBe(false);
    expect(onAnswerFinished).toHaveBeenCalledOnce();
  });

  it("submits a spoken answer once when the candidate says they are done", async () => {
    const { audio, capture, advance, onAnswerFinished, onAnswerStartedChange, send, track } =
      await startedAudio();

    audio.setListening(true);
    audio.finishAnswer();
    expect(onAnswerFinished).not.toHaveBeenCalled();

    capture.emit(0.03);
    expect(onAnswerStartedChange).toHaveBeenLastCalledWith(true);
    audio.finishAnswer();
    expect(onAnswerFinished).toHaveBeenCalledOnce();
    expect(onAnswerStartedChange).toHaveBeenLastCalledWith(false);
    expect(track.enabled).toBe(false);

    advance(6_000);
    capture.emit(0);
    audio.finishAnswer();
    expect(onAnswerFinished).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it("never captures while paused for typing, and keeps the answer already started", async () => {
    const { audio, capture, advance, onAnswerFinished, onAnswerStartedChange, send, track } =
      await startedAudio();

    audio.setListening(true);
    capture.emit(0.03);
    audio.setPaused(true);
    expect(track.enabled).toBe(false);
    capture.emit(0.03);
    expect(send).toHaveBeenCalledOnce();

    audio.setListening(true);
    expect(track.enabled).toBe(false);
    audio.setPaused(false);
    expect(track.enabled).toBe(true);
    expect(onAnswerStartedChange).toHaveBeenLastCalledWith(true);

    // Silence still completes the resumed answer.
    advance(5_100);
    capture.emit(0);
    expect(onAnswerFinished).toHaveBeenCalledOnce();
  });

  it("can submit an answer that was muted after speaking, but not carry it to the next turn", async () => {
    const { audio, capture, onAnswerFinished } = await startedAudio();
    audio.setListening(true);
    capture.emit(0.03);
    audio.setMuted(true);
    audio.finishAnswer();
    expect(onAnswerFinished).toHaveBeenCalledOnce();

    audio.setMuted(false);
    audio.setListening(true);
    capture.emit(0.03);
    audio.setListening(false);
    audio.setListening(true);
    audio.finishAnswer();
    expect(onAnswerFinished).toHaveBeenCalledOnce();
  });
});

describe("BrowserInterviewAudio startup resilience", () => {
  it("returns false if stopped during final capture resume", async () => {
    const { audio, context, send, track } = audioHarness();
    const pending = Promise.withResolvers<void>();
    context.resume.mockResolvedValueOnce(undefined).mockReturnValueOnce(pending.promise);
    const starting = audio.start(send);
    await vi.waitFor(() => expect(context.resume).toHaveBeenCalledTimes(2));
    audio.stop();
    pending.resolve();
    await expect(starting).resolves.toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("keeps playback available when microphone acquisition fails and retries capture later", async () => {
    const { audio, acquireMedia, stream, gain, context, track, send } = audioHarness();
    acquireMedia
      .mockRejectedValueOnce(new Error("permission denied"))
      .mockResolvedValueOnce(stream);
    await expect(audio.start(send)).resolves.toBe(false);
    expect(gain.gain.value).toBe(0.8);
    expect(context.close).not.toHaveBeenCalled();
    await expect(audio.start(send)).resolves.toBe(true);
    expect(acquireMedia).toHaveBeenCalledTimes(2);
    audio.stop();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("keeps the chosen volume when audio is rebuilt after a cancelled start", async () => {
    const { audio, context, source, send } = audioHarness();
    vi.spyOn(context, "createGain").mockImplementation(() =>
      Object.assign(new FakeNode(), { gain: { value: 1 } }),
    );
    await audio.start(send);
    audio.setVolume(0.3);
    audio.stop();
    await audio.start(send);
    await audio.playPcm16(new ArrayBuffer(4));
    expect(source.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ gain: { value: 0.3 } }),
    );
  });

  it("stops a microphone stream that resolves after startup was cancelled", async () => {
    const { audio, acquireMedia, stream, context, track, send } = audioHarness();
    let resolveMedia: ((stream: CaptureStream) => void) | undefined;
    acquireMedia.mockImplementationOnce(
      () =>
        new Promise<CaptureStream>((resolve) => {
          resolveMedia = resolve;
        }),
    );
    const starting = audio.start(send);
    await vi.waitFor(() => expect(resolveMedia).toBeTypeOf("function"));
    audio.stop();
    resolveMedia?.(stream);
    await expect(starting).resolves.toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
  });
});

// A cancelled startup must not own the graph created by a later start.
describe("BrowserInterviewAudio replacement startup", () => {
  it("keeps replacement capture alive when an obsolete context resumes", async () => {
    const { audio, context, track, capture, send } = audioHarness();
    const pending = Promise.withResolvers<void>();
    context.resume.mockReturnValueOnce(pending.promise);
    const obsolete = audio.start(send);
    audio.stop();
    await expect(audio.start(send)).resolves.toBe(true);
    pending.resolve();
    await expect(obsolete).resolves.toBe(false);
    audio.setListening(true);
    capture.emit(0.03);
    expect(send).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });

  it("keeps replacement capture alive when obsolete acquisition rejects", async () => {
    const { audio, acquireMedia, context, track, capture, send } = audioHarness();
    const pending = Promise.withResolvers<CaptureStream>();
    acquireMedia.mockReturnValueOnce(pending.promise);
    const obsolete = audio.start(send);
    await vi.waitFor(() => expect(acquireMedia).toHaveBeenCalledOnce());
    audio.stop();
    await expect(audio.start(send)).resolves.toBe(true);
    pending.reject(new Error("old permission request failed"));
    await expect(obsolete).resolves.toBe(false);
    audio.setListening(true);
    capture.emit(0.03);
    expect(send).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });
});
