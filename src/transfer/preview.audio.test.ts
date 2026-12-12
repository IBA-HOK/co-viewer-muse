/**
 * @vitest-environment jsdom
 *
 * These tests drive the real `generatePreviewRendition` render path without a
 * browser: the media element, canvas, WebCodecs and Web Audio APIs are faked.
 * They assert the produced WebM structure rather than the encoder internals.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generatePreviewRendition, MAX_AUDIO_DECODE_BYTES } from './preview';
import type { LocalMediaMeta } from '../types';

const META: LocalMediaMeta = {
  fileName: 'movie.mp4',
  sizeBytes: 10_000_000,
  durationSec: 2,
  mimeType: 'video/mp4',
};

function ascii(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => String.fromCharCode(value)).join('');
}

interface FakeFrameInit {
  timestamp?: number;
  duration?: number;
}

class FakeVideoDecoder {
  static supported = true;
  static isConfigSupported = vi.fn(async () => ({
    supported: FakeVideoDecoder.supported,
  }));
  constructor(_init: unknown) {}
  close() {}
}

class FakeVideoFrame {
  timestamp: number;
  duration: number;
  constructor(_source: unknown, init: FakeFrameInit = {}) {
    this.timestamp = init.timestamp ?? 0;
    this.duration = init.duration ?? 41_667;
  }
  close() {}
}

class FakeVideoEncoder {
  static isConfigSupported = vi.fn(async () => ({ supported: true }));
  private readonly output: (chunk: unknown) => void;
  constructor(init: { output: (chunk: unknown) => void; error: () => void }) {
    this.output = init.output;
  }
  configure(_config: Record<string, unknown>) {}
  encode(frame: FakeVideoFrame, options?: { keyFrame?: boolean }) {
    const bytes = Uint8Array.from([1, 2, 3, 4]);
    this.output({
      type: options?.keyFrame ? 'key' : 'delta',
      timestamp: frame.timestamp,
      duration: frame.duration,
      byteLength: bytes.length,
      copyTo(destination: ArrayBuffer) {
        new Uint8Array(destination).set(bytes);
      },
    });
  }
  flush() {
    return Promise.resolve();
  }
  close() {}
}

const OPUS_HEAD = (() => {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode('OpusHead'));
  head[8] = 1;
  head[9] = 2;
  head[10] = 312 & 0xff;
  head[11] = 312 >> 8;
  head[12] = 0x80;
  head[13] = 0xbb;
  return head;
})();

class FakeAudioData {
  init: {
    timestamp: number;
    numberOfFrames: number;
    numberOfChannels: number;
  };
  constructor(init: {
    timestamp: number;
    numberOfFrames: number;
    numberOfChannels: number;
  }) {
    this.init = init;
  }
  close() {}
}

class FakeAudioEncoder {
  static audioDecodeFails = false;
  static isConfigSupported = vi.fn(async () => ({ supported: true }));
  private readonly output: (
    chunk: unknown,
    metadata?: { decoderConfig?: { description?: unknown } }
  ) => void;
  constructor(init: {
    output: (
      chunk: unknown,
      metadata?: { decoderConfig?: { description?: unknown } }
    ) => void;
    error: () => void;
  }) {
    this.output = init.output;
  }
  configure(_config: Record<string, unknown>) {}
  encode(data: FakeAudioData) {
    const bytes = Uint8Array.from([9, 9, 9]);
    this.output(
      {
        timestamp: data.init.timestamp,
        duration: 20_000,
        byteLength: bytes.length,
        copyTo(destination: ArrayBuffer) {
          new Uint8Array(destination).set(bytes);
        },
      },
      { decoderConfig: { description: OPUS_HEAD } }
    );
  }
  flush() {
    return Promise.resolve();
  }
  close() {}
}

class FakeOfflineAudioContext {
  constructor(
    _channels: number,
    _length: number,
    readonly sampleRate: number
  ) {}
  async decodeAudioData(_data: ArrayBuffer) {
    if (FakeAudioEncoder.audioDecodeFails) {
      throw new Error('cannot decode audio');
    }
    const length = 48_000 * 2;
    const channels = [new Float32Array(length), new Float32Array(length)];
    return {
      numberOfChannels: 2,
      length,
      sampleRate: 48_000,
      getChannelData: (channel: number) => channels[channel],
    };
  }
}

class FakeOffscreenCanvas {
  constructor(
    readonly width: number,
    readonly height: number
  ) {}
  getContext() {
    return { drawImage: vi.fn() };
  }
}

class FakeMediaSource {
  static isTypeSupported(mimeType: string) {
    return mimeType.includes('vp8');
  }
}

function installVideoElement() {
  const listeners = new Map<string, Set<() => void>>();
  const video = {
    preload: '',
    muted: false,
    playsInline: false,
    src: '',
    videoWidth: 640,
    videoHeight: 360,
    duration: 2,
    currentTime: 0,
    ended: false,
    playbackRate: 1,
    addEventListener(type: string, listener: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
      if (type === 'loadedmetadata') queueMicrotask(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    play: vi.fn(async () => {}),
    pause: vi.fn(),
    removeAttribute: vi.fn(),
    load: vi.fn(),
    requestVideoFrameCallback(listener: () => void) {
      queueMicrotask(() => {
        video.currentTime = Math.min(
          video.duration,
          video.currentTime + 0.25
        );
        if (video.currentTime >= video.duration) video.ended = true;
        listener();
      });
      return 1;
    },
  };
  return video;
}

function installVisualMocks() {
  vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
  vi.stubGlobal('VideoEncoder', FakeVideoEncoder);
  vi.stubGlobal('VideoFrame', FakeVideoFrame);
  vi.stubGlobal('EncodedVideoChunk', class {});
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
  vi.stubGlobal('MediaSource', FakeMediaSource);
  return installVideoElement();
}

function installAudioMocks() {
  vi.stubGlobal('AudioEncoder', FakeAudioEncoder);
  vi.stubGlobal('AudioData', FakeAudioData);
  vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
}

let realCreateElement: typeof document.createElement;
let videoElement: ReturnType<typeof installVideoElement>;

beforeEach(() => {
  FakeVideoDecoder.supported = true;
  FakeAudioEncoder.audioDecodeFails = false;
  videoElement = installVisualMocks();
  realCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag === 'video') return videoElement as unknown as HTMLElement;
    return realCreateElement(tag);
  }) as typeof document.createElement);
  Object.defineProperty(URL, 'createObjectURL', {
    value: vi.fn(() => 'blob:preview'),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe('preview rendition audio (#83 follow-up)', () => {
  it('writes a VP8 + Opus WebM when Web Audio and AudioEncoder are available', async () => {
    installAudioMocks();
    const result = await generatePreviewRendition(
      new File([new Uint8Array(64)], 'movie.mp4', { type: 'video/mp4' }),
      META,
      { timeoutMs: 3000 }
    );

    expect(result).not.toBeNull();
    expect(result!.meta.mimeType).toContain('opus');
    expect(result!.file.type).toContain('opus');
    const bytes = new Uint8Array(await result!.file.arrayBuffer());
    const text = ascii(bytes);
    expect(text).toContain('V_VP8');
    expect(text).toContain('A_OPUS');
    expect(text).toContain('OpusHead');
  });

  it('falls back to the silent preview when AudioEncoder is missing', async () => {
    installAudioMocks();
    vi.stubGlobal('AudioEncoder', undefined);
    const result = await generatePreviewRendition(
      new File([new Uint8Array(64)], 'movie.mp4', { type: 'video/mp4' }),
      META,
      { timeoutMs: 3000 }
    );

    expect(result).not.toBeNull();
    expect(result!.file.type).toBe('video/webm;codecs=vp8');
    const text = ascii(new Uint8Array(await result!.file.arrayBuffer()));
    expect(text).toContain('V_VP8');
    expect(text).not.toContain('A_OPUS');
  });

  it('falls back to the silent preview when audio decoding fails', async () => {
    installAudioMocks();
    FakeAudioEncoder.audioDecodeFails = true;
    const result = await generatePreviewRendition(
      new File([new Uint8Array(64)], 'movie.mp4', { type: 'video/mp4' }),
      META,
      { timeoutMs: 3000 }
    );

    expect(result).not.toBeNull();
    expect(result!.file.type).toBe('video/webm;codecs=vp8');
    const text = ascii(new Uint8Array(await result!.file.arrayBuffer()));
    expect(text).not.toContain('A_OPUS');
  });

  it('does not read the whole file when it exceeds the byte cap despite a known duration', async () => {
    installAudioMocks();
    videoElement.duration = 300;
    videoElement.requestVideoFrameCallback = (listener: () => void) => {
      queueMicrotask(() => {
        videoElement.currentTime = 300;
        videoElement.ended = true;
        listener();
      });
      return 1;
    };
    const file = new File([new Uint8Array(64)], 'movie.mp4', {
      type: 'video/mp4',
    });
    Object.defineProperty(file, 'size', {
      value: MAX_AUDIO_DECODE_BYTES + 1,
    });
    const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer');

    const result = await generatePreviewRendition(
      file,
      { ...META, durationSec: 300 },
      { timeoutMs: 3000 }
    );

    expect(arrayBufferSpy).not.toHaveBeenCalled();
    expect(result).not.toBeNull();
    expect(result!.file.type).toBe('video/webm;codecs=vp8');
    const text = ascii(new Uint8Array(await result!.file.arrayBuffer()));
    expect(text).not.toContain('A_OPUS');
  });

  it('returns null so the caller keeps the full-file path when video decoding fails', async () => {
    installAudioMocks();
    FakeVideoDecoder.supported = false;
    const result = await generatePreviewRendition(
      new File([new Uint8Array(64)], 'movie.mp4', { type: 'video/mp4' }),
      META,
      { timeoutMs: 3000 }
    );

    expect(result).toBeNull();
  });
});
