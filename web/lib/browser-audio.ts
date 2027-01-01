import {
  browserAudioPlatform,
  type InterviewAudioPlatform,
  type InterviewAudioContext,
  type CaptureStream,
  type AudioGraphNode,
  type CaptureNode,
  type AudioGain,
  type PlaybackSource,
} from "./audio-platform";

export const INPUT_SAMPLE_RATE = 24_000;

export const DEFAULT_OUTPUT_VOLUME = 0.8;

const SILENCE_MS = 5_000;

const SPEECH_LEVEL = 0.025;

const MAX_PLAYBACK_QUEUE = 32;

export type AudioCallbacks = {
  onCaptureUnavailable?: () => void;
  onLevel: (level: number) => void;
  /** The spoken answer ended, by silence or by `finishAnswer`. */
  onAnswerFinished: () => void;
  /** Whether the open answer contains speech that `finishAnswer` could submit. */
  onAnswerStartedChange: (started: boolean) => void;
  onSpeakingChange: (speaking: boolean) => void;
};

type CaptureFrame = { pcm: ArrayBuffer; level: number };

type PlaybackChunk = { data: ArrayBuffer; sampleRate: number };

export class BrowserInterviewAudio {
  private context?: InterviewAudioContext;
  private media?: CaptureStream;
  private captureSource?: AudioGraphNode;
  private captureNode?: CaptureNode;
  private silentGain?: AudioGain;
  private playbackGain?: AudioGain;
  private volume = DEFAULT_OUTPUT_VOLUME;
  private playbackAt = 0;
  private playbackSources = new Set<PlaybackSource>();
  private playbackQueue: PlaybackChunk[] = [];
  private playbackDrain?: Promise<void>;
  private playbackGeneration = 0;
  private startPromise?: Promise<boolean>;
  private send?: (data: ArrayBuffer) => void;
  private listeningRequested = false;
  private paused = false;
  private captureEnabled = false;
  private muted = false;
  private heardSpeech = false;
  private answerStarted = false;
  private lastSpeechAt = 0;
  private commitSent = false;
  private lastLevelEmittedAt = 0;
  private lifecycleGeneration = 0;

  constructor(
    private readonly callbacks: AudioCallbacks,
    private readonly platform: InterviewAudioPlatform = browserAudioPlatform,
  ) {}

  start(send: (data: ArrayBuffer) => void): Promise<boolean> {
    this.send = send;

    if (this.startPromise) {
      return this.startPromise;
    }

    const generation = this.lifecycleGeneration;
    const startPromise = this.initialize(generation);
    this.startPromise = startPromise;

    return startPromise.finally(() => {
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
    });
  }

  private async initialize(generation: number): Promise<boolean> {
    if (this.context && this.media) {
      const tracks = this.media.getAudioTracks();

      if (tracks.some((track) => track.readyState !== "ended")) {
        await this.context.resume();

        return generation === this.lifecycleGeneration;
      }

      this.cleanupCapture();
    }

    if (!this.context || !this.playbackGain) {
      if (this.context || this.media || this.captureNode) {
        this.cleanup();
      }

      try {
        const context = this.platform.createContext({
          latencyHint: "interactive",
          sampleRate: INPUT_SAMPLE_RATE,
        });

        this.context = context;
        this.playbackGain = context.createGain();
        this.playbackGain.gain.value = this.volume;
        this.playbackGain.connect(context.destination);
        // Unlock playback while this method is still running from the topic-button gesture.
        await context.resume();

        if (generation !== this.lifecycleGeneration) {
          return false;
        }
      } catch (error) {
        if (generation === this.lifecycleGeneration) {
          this.cleanup();
        }

        throw error;
      }
    }

    return this.initializeCapture(generation);
  }

  private async initializeCapture(generation: number): Promise<boolean> {
    const context = this.context;

    if (!context) {
      return false;
    }

    try {
      await context.audioWorklet.addModule("/audio-capture.worklet.js");

      if (generation !== this.lifecycleGeneration || context !== this.context) {
        return false;
      }

      const media = await context.acquireMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (generation !== this.lifecycleGeneration || context !== this.context) {
        for (const track of media.getTracks()) {
          track.stop();
        }

        return false;
      }

      this.media = media;

      for (const track of media.getAudioTracks()) {
        track.onended = this.handleCaptureEnded;
      }

      this.syncMicrophoneTrack();
      this.captureSource = this.media.createSource();
      this.captureNode = context.createCaptureNode();
      this.silentGain = context.createGain();
      this.silentGain.gain.value = 0;
      this.captureSource.connect(this.captureNode);
      this.captureNode.connect(this.silentGain).connect(context.destination);
      this.captureNode.port.onmessage = (event: MessageEvent<CaptureFrame>) => {
        this.handleCapture(event.data);
      };

      await context.resume();

      if (generation !== this.lifecycleGeneration || context !== this.context) {
        return false;
      }

      this.syncCaptureState();

      return true;
    } catch {
      // Microphone permission/device failures must not discard an already-unlocked
      // playback graph: the examiner can still speak while the candidate types.
      if (generation === this.lifecycleGeneration && context === this.context) {
        this.cleanupCapture();
      }

      return false;
    }
  }

  private handleCapture({ pcm, level }: CaptureFrame): void {
    const now = this.platform.now();

    if (now - this.lastLevelEmittedAt >= 80) {
      this.lastLevelEmittedAt = now;
      this.callbacks.onLevel(Math.min(1, level * 8));
    }

    if (!this.captureEnabled || this.muted) {
      return;
    }

    // Do not open a provider audio turn for ambient silence. Besides wasting
    // bandwidth, an empty audio turn prevents the candidate from switching to
    // the typed-answer fallback while the interviewer is listening.
    if (!this.heardSpeech && level < SPEECH_LEVEL) {
      return;
    }

    this.send?.(pcm);

    if (level >= SPEECH_LEVEL) {
      this.heardSpeech = true;
      this.lastSpeechAt = now;
      this.commitSent = false;
      this.setAnswerStarted(true);

      return;
    }

    if (this.heardSpeech && !this.commitSent && now - this.lastSpeechAt >= SILENCE_MS) {
      this.submitAnswer();
    }
  }

  /** Submits the spoken answer now instead of waiting for the silence limit. */
  finishAnswer(): void {
    if (this.answerStarted) {
      this.submitAnswer();
    }
  }

  private submitAnswer(): void {
    this.commitSent = true;
    this.listeningRequested = false;
    this.captureEnabled = false;
    this.setAnswerStarted(false);
    this.syncMicrophoneTrack();
    this.callbacks.onAnswerFinished();
  }

  private setAnswerStarted(started: boolean): void {
    if (this.answerStarted !== started) {
      this.answerStarted = started;
      this.callbacks.onAnswerStartedChange(started);
    }
  }

  setListening(listening: boolean): void {
    this.listeningRequested = listening;

    if (!listening) {
      this.setAnswerStarted(false);
    }

    this.syncCaptureState();
  }

  /** Stops capture, for example while typing, without giving up the open answer. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    this.syncCaptureState();
  }

  private syncCaptureState(): void {
    const wasEnabled = this.captureEnabled;
    this.captureEnabled =
      this.listeningRequested && !this.paused && this.playbackSources.size === 0;
    this.syncMicrophoneTrack();

    if (this.captureEnabled && !wasEnabled) {
      this.heardSpeech = this.answerStarted;
      this.commitSent = false;
      this.lastSpeechAt = this.platform.now();
    }
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) {
      return;
    }

    this.muted = muted;
    // Speech heard before a mute boundary must never complete a later turn.
    // Reset VAD on both mute and unmute so a long mute cannot produce a stale
    // five-second-silence commit as soon as capture resumes.
    this.heardSpeech = false;
    this.commitSent = false;
    this.lastSpeechAt = this.platform.now();
    this.syncMicrophoneTrack();
  }

  private syncMicrophoneTrack(): void {
    const enabled = this.captureEnabled && !this.muted;

    for (const track of this.media?.getAudioTracks() ?? []) {
      track.enabled = enabled;
    }
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));

    if (this.playbackGain) {
      this.playbackGain.gain.value = this.volume;
    }
  }

  private readonly handleCaptureEnded = (): void => {
    if (!this.media) {
      return;
    }

    this.cleanupCapture();
    this.callbacks.onCaptureUnavailable?.();
  };

  async playPcm16(frame: ArrayBuffer | Blob, sampleRate = INPUT_SAMPLE_RATE): Promise<void> {
    // A socket close or turn interruption can happen while the Blob is being read.
    const generation = this.playbackGeneration;
    let data: ArrayBuffer;

    try {
      data = frame instanceof Blob ? await frame.arrayBuffer() : frame;
    } catch (error) {
      if (generation === this.playbackGeneration) {
        throw error;
      }

      return;
    }

    if (generation !== this.playbackGeneration) {
      return;
    }

    if (data.byteLength < 2) {
      return;
    }

    if (data.byteLength % 2 !== 0) {
      throw new Error("Received an invalid PCM16 frame.");
    }

    if (!this.context || !this.playbackGain) {
      return;
    }

    const chunk = { data, sampleRate };

    if (this.playbackDrain) {
      if (this.playbackQueue.length >= MAX_PLAYBACK_QUEUE) {
        // Drop the oldest waiting frame when a network burst would delay playback.
        this.playbackQueue.shift();
      }

      this.playbackQueue.push(chunk);
    } else {
      this.playbackDrain = this.drainPlayback(
        this.context,
        this.playbackGain,
        this.playbackGeneration,
        chunk,
      );
    }

    await this.playbackDrain;
  }

  private async drainPlayback(
    context: InterviewAudioContext,
    gain: AudioGain,
    generation: number,
    first: PlaybackChunk,
  ): Promise<void> {
    try {
      await context.resume();

      if (generation !== this.playbackGeneration) {
        return;
      }

      // Once the shared context resumes, schedule the queued frames in arrival order.
      this.schedulePcm16(context, gain, first);

      for (const chunk of this.playbackQueue) {
        this.schedulePcm16(context, gain, chunk);
      }
    } catch (error) {
      if (generation === this.playbackGeneration) {
        this.callbacks.onSpeakingChange(false);
        throw error;
      }
    } finally {
      if (generation === this.playbackGeneration) {
        this.playbackQueue = [];
        this.playbackDrain = undefined;
      }
    }
  }

  private schedulePcm16(
    context: InterviewAudioContext,
    playbackGain: AudioGain,
    { data, sampleRate }: PlaybackChunk,
  ): void {
    const pcm = new Int16Array(data);
    const buffer = context.createBuffer(1, pcm.length, sampleRate);
    const channel = buffer.getChannelData(0);

    for (let index = 0; index < pcm.length; index += 1) {
      channel[index] = pcm[index] / 32768;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(playbackGain);
    const startAt = Math.max(context.currentTime + 0.025, this.playbackAt);
    this.playbackAt = startAt + buffer.duration;
    this.playbackSources.add(source);
    // The server can mark the next question as listening before the browser has
    // drained its scheduled PCM. Keep speaker output out of the microphone.
    this.syncCaptureState();
    this.callbacks.onSpeakingChange(true);
    source.onended = () => this.finishPlayback(source);

    try {
      source.start(startAt);
    } catch (error) {
      this.playbackSources.delete(source);
      this.syncCaptureState();
      throw error;
    }
  }

  private finishPlayback(source: PlaybackSource): void {
    this.playbackSources.delete(source);

    if (this.playbackSources.size !== 0 || this.playbackQueue.length !== 0) {
      return;
    }

    this.callbacks.onSpeakingChange(false);
    this.syncCaptureState();
  }

  interruptPlayback(): void {
    this.playbackGeneration += 1;
    this.playbackDrain = undefined;
    this.playbackQueue = [];

    for (const source of this.playbackSources) {
      try {
        source.stop();
      } catch {
        // An already-ended source is safe to discard.
      }
    }

    this.playbackSources.clear();
    this.playbackAt = this.context?.currentTime ?? 0;
    this.callbacks.onSpeakingChange(false);
    this.syncCaptureState();
  }

  stop(): void {
    this.lifecycleGeneration += 1;
    this.startPromise = undefined;
    this.listeningRequested = false;
    this.setAnswerStarted(false);
    this.captureEnabled = false;
    this.interruptPlayback();
    this.cleanup();
  }

  private cleanup(): void {
    const context = this.context;
    this.cleanupCapture();
    this.playbackGain?.disconnect();
    this.playbackGain = undefined;
    this.context = undefined;
    this.send = undefined;
    this.playbackQueue = [];
    this.playbackDrain = undefined;

    if (context) {
      void context.close().catch(() => undefined);
    }
  }

  private cleanupCapture(): void {
    const media = this.media;
    this.media = undefined;

    for (const track of media?.getTracks() ?? []) {
      if (track.onended === this.handleCaptureEnded) {
        track.onended = null;
      }

      track.stop();
    }

    this.captureSource?.disconnect();
    this.captureNode?.disconnect();
    this.silentGain?.disconnect();
    this.captureSource = undefined;
    this.captureNode = undefined;
    this.silentGain = undefined;
    this.captureEnabled = false;
  }
}
