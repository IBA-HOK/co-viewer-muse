import { describe, expect, it } from 'vitest';
import {
  downmixToStereo,
  floatToInt16,
  isAudioLikeFile,
  needsAudioTranscode,
  transcodeAudio,
} from './transcodeAudio';

describe('isAudioLikeFile / needsAudioTranscode', () => {
  it('always converts m4a/aac even when canPlayType claims support', () => {
    const canPlay = () => 'maybe';
    expect(
      needsAudioTranscode({ name: 'song.m4a', type: 'audio/mp4' }, canPlay)
    ).toBe(true);
    expect(
      needsAudioTranscode({ name: 'song.aac', type: 'audio/aac' }, canPlay)
    ).toBe(true);
    // Extension alone is enough when the OS reports no MIME type.
    expect(needsAudioTranscode({ name: 'song.M4A', type: '' }, canPlay)).toBe(
      true
    );
  });

  it('never converts mp3 or video files', () => {
    const canPlay = () => '';
    expect(
      needsAudioTranscode({ name: 'song.mp3', type: 'audio/mpeg' }, canPlay)
    ).toBe(false);
    expect(
      needsAudioTranscode({ name: 'clip.mp4', type: 'video/mp4' }, canPlay)
    ).toBe(false);
    expect(isAudioLikeFile({ name: 'clip.mkv', type: '' })).toBe(false);
  });

  it('converts other audio only when the browser cannot play it', () => {
    expect(
      needsAudioTranscode({ name: 'song.flac', type: 'audio/flac' }, () => '')
    ).toBe(true);
    expect(
      needsAudioTranscode(
        { name: 'song.flac', type: 'audio/flac' },
        () => 'probably'
      )
    ).toBe(false);
    expect(
      needsAudioTranscode({ name: 'song.ogg', type: '' }, () => '')
    ).toBe(true);
  });
});

describe('floatToInt16', () => {
  it('clamps and scales', () => {
    expect(floatToInt16(0)).toBe(0);
    expect(floatToInt16(1)).toBe(0x7fff);
    expect(floatToInt16(-1)).toBe(-0x8000);
    expect(floatToInt16(2)).toBe(0x7fff);
    expect(floatToInt16(-2)).toBe(-0x8000);
  });
});

describe('downmixToStereo', () => {
  it('keeps mono and folds extra channels into stereo', () => {
    const mono = {
      numberOfChannels: 1,
      length: 2,
      sampleRate: 44100,
      duration: 2 / 44100,
      getChannelData: () => Float32Array.from([0.1, -0.2]),
    };
    expect(downmixToStereo(mono)).toHaveLength(1);

    const channels = [
      Float32Array.from([0, 0]),
      Float32Array.from([0, 0]),
      Float32Array.from([1, -1]),
    ];
    const surround = {
      numberOfChannels: 3,
      length: 2,
      sampleRate: 44100,
      duration: 2 / 44100,
      getChannelData: (ch: number) => channels[ch],
    };
    const [left, right] = downmixToStereo(surround);
    expect(left[0]).toBeCloseTo(0.707);
    expect(right[1]).toBeCloseTo(-0.707);
  });
});

describe('transcodeAudio', () => {
  it('falls back to MP3 when WebCodecs Opus encoding is unavailable', async () => {
    const sampleRate = 44100;
    const length = sampleRate; // 1 second of a 440 Hz sine, stereo
    const sine = Float32Array.from({ length }, (_, i) =>
      Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.5
    );
    const progress: number[] = [];
    const out = await transcodeAudio(
      new File(['fake-m4a'], 'my song.m4a', { type: 'audio/mp4' }),
      {
        onProgress: (ratio) => progress.push(ratio),
        decode: async () => ({
          numberOfChannels: 2,
          length,
          sampleRate,
          duration: 1,
          getChannelData: () => sine,
        }),
      }
    );
    expect(out.name).toBe('my song.mp3');
    expect(out.type).toBe('audio/mpeg');
    // 128 kbps for ~1 s is ~16 KB; allow encoder padding either way.
    expect(out.size).toBeGreaterThan(8_000);
    expect(out.size).toBeLessThan(32_000);
    const bytes = new Uint8Array(await out.arrayBuffer());
    // First MP3 frame sync: 0xFF 0xFB (MPEG1 Layer III, no CRC).
    const syncIndex = bytes.findIndex(
      (b, i) => b === 0xff && (bytes[i + 1] & 0xe0) === 0xe0
    );
    expect(syncIndex).toBeGreaterThanOrEqual(0);
    expect(progress[progress.length - 1]).toBe(1);
  });

  it('rejects sources that are too long', async () => {
    await expect(
      transcodeAudio(new File(['x'], 'long.m4a', { type: 'audio/mp4' }), {
        decode: async () => ({
          numberOfChannels: 1,
          length: 44100,
          sampleRate: 44100,
          duration: 21 * 60,
          getChannelData: () => new Float32Array(44100),
        }),
      })
    ).rejects.toThrow(/20分まで/);
  });

  it('encodes to Opus/WebM when WebCodecs AudioEncoder is available', async () => {
    const g = globalThis as Record<string, unknown>;
    const originalEncoder = g.AudioEncoder;
    const originalData = g.AudioData;
    class FakeAudioData {
      constructor(public init: { timestamp: number }) {}
      close() {}
    }
    class FakeAudioEncoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      encodeQueueSize = 0;
      constructor(
        private init: {
          output: (chunk: unknown, metadata?: unknown) => void;
        }
      ) {}
      configure() {}
      encode(data: FakeAudioData) {
        const bytes = Uint8Array.from([0xfc, 0x01, 0x02, 0x03]);
        this.init.output(
          {
            timestamp: data.init.timestamp,
            duration: 20_000,
            byteLength: bytes.length,
            copyTo: (dest: ArrayBuffer) =>
              new Uint8Array(dest).set(bytes),
          },
          {
            decoderConfig: {
              description: (() => {
                const head = new Uint8Array(19);
                head.set(new TextEncoder().encode('OpusHead'), 0);
                head[8] = 1;
                head[9] = 2;
                head[10] = 312 & 0xff;
                head[11] = 312 >> 8;
                return head.buffer;
              })(),
            },
          }
        );
      }
      async flush() {}
      close() {}
    }
    g.AudioEncoder = FakeAudioEncoder;
    g.AudioData = FakeAudioData;
    try {
      const sampleRate = 48_000;
      const length = sampleRate / 2; // 0.5 s -> 25 Opus frames
      const out = await transcodeAudio(
        new File(['fake-m4a'], 'song.m4a', { type: 'audio/mp4' }),
        {
          decode: async () => ({
            numberOfChannels: 2,
            length,
            sampleRate,
            duration: 0.5,
            getChannelData: () => new Float32Array(length),
          }),
        }
      );
      expect(out.name).toBe('song.webm');
      expect(out.type).toBe('audio/webm;codecs=opus');
      const bytes = new Uint8Array(await out.arrayBuffer());
      // EBML magic at the start, A_OPUS codec id and OpusHead inside.
      expect(Array.from(bytes.subarray(0, 4))).toEqual([
        0x1a, 0x45, 0xdf, 0xa3,
      ]);
      const text = new TextDecoder('latin1').decode(bytes);
      expect(text).toContain('webm');
      expect(text).toContain('A_OPUS');
      expect(text).toContain('OpusHead');
    } finally {
      g.AudioEncoder = originalEncoder;
      g.AudioData = originalData;
    }
  });
});
