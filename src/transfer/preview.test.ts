/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  generatePreviewRendition,
  isWebCodecsAvailable,
  MAX_AUDIO_DECODE_BYTES,
  previewDimensions,
  PREVIEW_HEIGHT,
  shouldDecodePreviewAudio,
} from './preview';
import type { LocalMediaMeta } from '../types';

const META: LocalMediaMeta = {
  fileName: 'movie.mp4',
  sizeBytes: 10_000_000,
  durationSec: 120,
  mimeType: 'video/mp4',
};

class FakeVideoDecoder {}
class FakeVideoEncoder {}
class FakeVideoFrame {
  close() {}
}
class FakeEncodedVideoChunk {}

function installWebCodecs() {
  vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
  vi.stubGlobal('VideoEncoder', FakeVideoEncoder);
  vi.stubGlobal('VideoFrame', FakeVideoFrame);
  vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('preview rendition (#83)', () => {
  it('reports WebCodecs unavailable when the decoder/encoder classes are missing', () => {
    expect(isWebCodecsAvailable({})).toBe(false);
    expect(isWebCodecsAvailable({ VideoEncoder: FakeVideoEncoder })).toBe(false);
    vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
    vi.stubGlobal('VideoEncoder', FakeVideoEncoder);
    vi.stubGlobal('VideoFrame', FakeVideoFrame);
    vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
    expect(isWebCodecsAvailable()).toBe(true);
  });

  it('returns null without generating anything when WebCodecs is unavailable', async () => {
    const render = vi.fn();
    const result = await generatePreviewRendition(
      new File([new Uint8Array(32)], 'movie.mp4', { type: 'video/mp4' }),
      META,
      { render }
    );
    expect(result).toBeNull();
    expect(render).not.toHaveBeenCalled();
  });

  it('produces a ~240p preview file when WebCodecs is mocked as available', async () => {
    installWebCodecs();
    const render = vi.fn(async () => new Blob([new Uint8Array(128)], { type: 'video/webm' }));
    const result = await generatePreviewRendition(
      new File([new Uint8Array(32)], 'movie.mp4', { type: 'video/mp4' }),
      META,
      { render }
    );

    expect(render).toHaveBeenCalledTimes(1);
    expect(result).not.toBeNull();
    expect(result!.height).toBe(PREVIEW_HEIGHT);
    expect(result!.meta.fileName).toBe('movie.240p.webm');
    expect(result!.meta.mimeType).toContain('video/webm');
    expect(result!.meta.durationSec).toBe(META.durationSec);
    expect(result!.file.size).toBe(128);
  });

  it('falls back to null when preview generation throws or returns nothing', async () => {
    installWebCodecs();
    const failing = vi.fn(async () => {
      throw new Error('encoder failed');
    });
    await expect(
      generatePreviewRendition(
        new File([new Uint8Array(32)], 'movie.mp4', { type: 'video/mp4' }),
        META,
        { render: failing }
      )
    ).resolves.toBeNull();

    const empty = vi.fn(async () => null);
    await expect(
      generatePreviewRendition(
        new File([new Uint8Array(32)], 'movie.mp4', { type: 'video/mp4' }),
        META,
        { render: empty }
      )
    ).resolves.toBeNull();
  });

  it('does not hang the full transfer when preview generation stalls', async () => {
    installWebCodecs();
    const result = await generatePreviewRendition(
      new File([new Uint8Array(32)], 'movie.mp4', { type: 'video/mp4' }),
      META,
      {
        timeoutMs: 20,
        render: () => new Promise<Blob | null>(() => {}),
      }
    );
    expect(result).toBeNull();
  });

  it('keeps the aspect ratio and even dimensions', () => {
    expect(previewDimensions(1920, 1080)).toEqual({ width: 426, height: 240 });
    expect(previewDimensions(1080, 1920)).toEqual({ width: 136, height: 240 });
    const odd = previewDimensions(1001, 777);
    expect(odd.width % 2).toBe(0);
    expect(odd.height % 2).toBe(0);
  });
});

describe('shouldDecodePreviewAudio byte cap (#161)', () => {
  it('rejects files over the byte cap even when the duration is known', () => {
    expect(
      shouldDecodePreviewAudio(MAX_AUDIO_DECODE_BYTES + 1, 300)
    ).toBe(false);
    expect(shouldDecodePreviewAudio(MAX_AUDIO_DECODE_BYTES, 300)).toBe(true);
  });

  it('keeps the byte cap when the duration is unknown or zero', () => {
    expect(
      shouldDecodePreviewAudio(MAX_AUDIO_DECODE_BYTES + 1, 0)
    ).toBe(false);
  });

  it('keeps the duration limit for known durations', () => {
    expect(shouldDecodePreviewAudio(1, 600)).toBe(true);
    expect(shouldDecodePreviewAudio(1, 601)).toBe(false);
  });
});
