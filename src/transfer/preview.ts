/**
 * Two-stage transfer helper: generate a ~240p preview rendition of a local
 * file with WebCodecs.
 *
 * The preview is deliberately best-effort. Safari / iPhone (and any browser
 * without the needed WebCodecs classes) returns null immediately, and any
 * generation error also resolves to null, so the caller can keep the #81
 * full-file path without ever blocking on the preview.
 *
 * Encoding path: the source is decoded by a detached <video> element (the
 * browser's own decoder, no demuxer dependency), frames are scaled down on a
 * canvas, and `VideoEncoder` emits VP8 chunks which a very small WebM muxer
 * turns into a playable, MSE-friendly Blob.
 *
 * Audio is best-effort on top of that: the source file is decoded to PCM with
 * Web Audio (`OfflineAudioContext.decodeAudioData`), downmixed to at most two
 * channels, resampled to 48 kHz when needed, and encoded to Opus with
 * `AudioEncoder`. The muxer writes both tracks into one WebM, interleaved by
 * timestamp. Any audio failure falls back to the silent VP8-only preview, so
 * audio can never cost the guest the preview (or the full transfer).
 */

import type { LocalMediaMeta } from '../types';

export const PREVIEW_HEIGHT = 240;
/** Target width for 16:9 sources (426 is the nearest even number to 240*16/9). */
export const PREVIEW_WIDTH = 426;
const PREVIEW_FPS = 24;
const PREVIEW_BITRATE = 350_000;

const OPUS_SAMPLE_RATE = 48_000;
const OPUS_BITRATE = 64_000;
const OPUS_FRAME_MS = 20;
/** Opus pre-skip used when the encoder does not expose a codec private block. */
const DEFAULT_OPUS_PRE_SKIP = 312;
/** How long to wait for audio after the video track is already finished. */
const AUDIO_GRACE_MS = 1500;
/**
 * Web Audio has no streaming decode, so decoding hours of PCM would be a large
 * allocation. Previews are short-lived by design; longer sources keep the
 * silent preview instead of risking an OOM.
 */
const MAX_AUDIO_DECODE_SEC = 600;
/**
 * Without a known duration there is no time-based guard, so cap the encoded
 * source size as well. The whole file is read into memory before Web Audio can
 * decode it; falling back to the silent preview is always preferable to
 * risking an OOM on a large, unbounded file.
 */
export const MAX_AUDIO_DECODE_BYTES = 128 * 1024 * 1024;

/**
 * Decide whether decoding the source's audio is safe. A known duration keeps
 * the original 600 s limit; an unknown/zero duration falls back to a byte
 * limit because `decodeAudioData` needs the entire file in memory. Anything
 * that cannot be measured is rejected.
 */
export function shouldDecodePreviewAudio(
  fileSize: number,
  durationSec: number
): boolean {
  if (!Number.isFinite(fileSize) || fileSize < 0) return false;
  if (Number.isFinite(durationSec) && durationSec > 0) {
    return durationSec <= MAX_AUDIO_DECODE_SEC;
  }
  return fileSize <= MAX_AUDIO_DECODE_BYTES;
}

/** MIME type of an audio-bearing preview, accepted by Chrome's MSE. */
export const PREVIEW_AUDIO_MIME = 'video/webm;codecs=vp8,opus';
/** MIME type of the legacy silent preview. */
export const PREVIEW_SILENT_MIME = 'video/webm;codecs=vp8';

export interface PreviewRendition {
  file: File;
  meta: LocalMediaMeta;
  width: number;
  height: number;
}

export interface PreviewGenerationOptions {
  /** Test seam / alternate encoder. Returning null means "no preview". */
  render?: (
    file: File,
    meta: LocalMediaMeta,
    target: { width: number; height: number },
    signal: AbortSignal
  ) => Promise<Blob | null>;
  /** Test seam for the capability gate. */
  isSupported?: () => boolean;
  /** Safety net so a hanging encoder cannot delay the full transfer forever. */
  timeoutMs?: number;
  previewHeight?: number;
}

type WebCodecsScope = {
  VideoDecoder?: unknown;
  VideoEncoder?: unknown;
  VideoFrame?: unknown;
  EncodedVideoChunk?: unknown;
  OffscreenCanvas?: unknown;
};

/**
 * The task allows supporting only codec/browser combinations where this
 * works. Requiring both decoder and encoder (plus VideoFrame) is the narrowest
 * honest gate: a browser that can only encode would still need a demuxer.
 */
export function isWebCodecsAvailable(
  scope: WebCodecsScope = globalThis as unknown as WebCodecsScope
): boolean {
  return (
    typeof scope.VideoDecoder === 'function' &&
    typeof scope.VideoEncoder === 'function' &&
    typeof scope.VideoFrame === 'function' &&
    typeof scope.EncodedVideoChunk === 'function'
  );
}

type AudioEncodingScope = {
  AudioEncoder?: unknown;
  AudioData?: unknown;
  OfflineAudioContext?: unknown;
  webkitOfflineAudioContext?: unknown;
};

/**
 * Audio is optional: `AudioEncoder` + `AudioData` encode Opus and Web Audio
 * (offline or webkit-prefixed) decodes the source to PCM. A browser missing
 * any of them simply gets the silent preview.
 */
export function isAudioEncodingAvailable(
  scope: AudioEncodingScope = globalThis as unknown as AudioEncodingScope
): boolean {
  return (
    typeof scope.AudioEncoder === 'function' &&
    typeof scope.AudioData === 'function' &&
    (typeof scope.OfflineAudioContext === 'function' ||
      typeof scope.webkitOfflineAudioContext === 'function')
  );
}

/**
 * The preview is consumed through a single MSE SourceBuffer, so only include
 * audio when the browser advertises support for the combined WebM type. When
 * MediaSource is absent (unit tests, non-MSE environments) try audio anyway.
 */
export function canMuxPreviewAudio(
  scope: {
    MediaSource?: { isTypeSupported?: (mimeType: string) => boolean };
  } = globalThis as unknown as {
    MediaSource?: { isTypeSupported?: (mimeType: string) => boolean };
  }
): boolean {
  const MediaSourceCtor = scope.MediaSource;
  if (!MediaSourceCtor || typeof MediaSourceCtor.isTypeSupported !== 'function') {
    return true;
  }
  try {
    return MediaSourceCtor.isTypeSupported(PREVIEW_AUDIO_MIME);
  } catch {
    return false;
  }
}

/** Pick an even width so encoders do not reject odd dimensions. */
export function previewDimensions(
  sourceWidth: number,
  sourceHeight: number,
  height = PREVIEW_HEIGHT
): { width: number; height: number } {
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return { width: PREVIEW_WIDTH, height };
  }
  const h = Math.max(2, Math.round(height / 2) * 2);
  const w = Math.max(2, Math.round((sourceWidth / sourceHeight) * h / 2) * 2);
  return { width: w, height: h };
}

function previewFileName(fileName: string): string {
  const base = fileName.replace(/\.[^./\\]+$/, '') || 'preview';
  return `${base}.240p.webm`.slice(0, 255);
}

/**
 * Generate a 240p preview. Never throws: unsupported / failed generation
 * resolves to null.
 */
export async function generatePreviewRendition(
  file: File,
  meta: LocalMediaMeta,
  options: PreviewGenerationOptions = {}
): Promise<PreviewRendition | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const supported = options.isSupported ?? (() => isWebCodecsAvailable());
    if (!supported()) return null;
    const target = previewDimensions(0, 0, options.previewHeight);
    const render = options.render ?? renderPreviewWithWebCodecs;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const blob = await Promise.race<Blob | null>([
      render(file, meta, target, controller.signal),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    if (timer != null) clearTimeout(timer);
    if (!blob || blob.size === 0) return null;
    const previewFile = new File([blob], previewFileName(meta.fileName), {
      type: blob.type || 'video/webm',
      lastModified: Date.now(),
    });
    return {
      file: previewFile,
      meta: {
        fileName: previewFile.name,
        sizeBytes: previewFile.size,
        durationSec: meta.durationSec,
        mimeType: previewFile.type || 'video/webm',
      },
      width: target.width,
      height: target.height,
    };
  } catch {
    return null;
  } finally {
    if (timer != null) clearTimeout(timer);
    controller.abort();
  }
}

/* -------------------------------------------------------------------------- */
/* Real WebCodecs implementation                                              */
/* -------------------------------------------------------------------------- */

interface EncodedChunkLike {
  type: 'key' | 'delta';
  timestamp: number;
  duration: number | null;
  byteLength: number;
  copyTo(destination: ArrayBuffer): void;
}

interface EncodedAudioChunkLike {
  timestamp: number;
  duration: number | null;
  byteLength: number;
  copyTo(destination: ArrayBuffer): void;
}

interface VideoEncoderLike {
  configure(config: Record<string, unknown>): void;
  encode(frame: unknown, options?: { keyFrame?: boolean }): void;
  flush(): Promise<void>;
  close(): void;
  readonly encodeQueueSize?: number;
  readonly state?: string;
}

interface AudioEncoderLike {
  configure(config: Record<string, unknown>): void;
  encode(data: unknown): void;
  flush(): Promise<void>;
  close(): void;
  readonly encodeQueueSize?: number;
  readonly state?: string;
}

interface VideoFrameLike {
  close(): void;
}

type EncoderCtor = new (init: {
  output: (chunk: EncodedChunkLike) => void;
  error: (error: unknown) => void;
}) => VideoEncoderLike;

type AudioEncoderCtor = {
  new (init: {
    output: (
      chunk: EncodedAudioChunkLike,
      metadata?: {
        decoderConfig?: { description?: unknown };
      }
    ) => void;
    error: (error: unknown) => void;
  }): AudioEncoderLike;
  isConfigSupported?: (config: Record<string, unknown>) => Promise<{
    supported?: boolean;
  }>;
};

type FrameCtor = new (
  source: CanvasImageSource,
  init?: { timestamp?: number; duration?: number }
) => VideoFrameLike;

type AudioDataCtor = new (init: {
  format: 'f32-planar';
  sampleRate: number;
  numberOfFrames: number;
  numberOfChannels: number;
  timestamp: number;
  data: Float32Array;
}) => { close?: () => void };

export interface PreviewAudioPacket {
  timestampUs: number;
  durationUs: number | null;
  bytes: Uint8Array;
}

export interface PreviewAudioTrack {
  sampleRate: number;
  numberOfChannels: number;
  preSkipSamples: number;
  codecPrivate: Uint8Array | null;
  packets: PreviewAudioPacket[];
}

interface MuxBlock {
  track: 1 | 2;
  timestampUs: number;
  durationUs: number | null;
  keyframe: boolean;
  bytes: Uint8Array;
}

/** Wait for an event with a bounded timeout. */
function waitForEvent(
  target: EventTarget,
  type: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      target.removeEventListener(type, onEvent);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      resolve(value);
    };
    const onEvent = () => finish(true);
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (signal?.aborted) {
      finish(false);
      return;
    }
    target.addEventListener(type, onEvent, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Wait at most `ms` for a promise; a timeout resolves to null. */
function settleWithin<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

/**
 * Minimal WebM (Matroska) muxer for one VP8 video track and, when available,
 * one Opus audio track. The file uses an unknown-size Segment, which browsers
 * accept for media blobs and MSE feeds. This is intentionally tiny: no cues
 * and no seeking index, but the two tracks are interleaved by presentation
 * time so MSE can append the file sequentially.
 */
class WebMWriter {
  private blocks: MuxBlock[] = [];
  private chunkCount = 0;
  private audio: PreviewAudioTrack | null = null;
  private readonly width: number;
  private readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  get framesEncoded(): number {
    return this.chunkCount;
  }

  addChunk(chunk: EncodedChunkLike): void {
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes.buffer);
    this.blocks.push({
      track: 1,
      timestampUs: Math.max(0, chunk.timestamp),
      durationUs: chunk.duration,
      keyframe: chunk.type === 'key',
      bytes,
    });
    this.chunkCount += 1;
  }

  addAudioTrack(track: PreviewAudioTrack): void {
    if (track.packets.length === 0) return;
    this.audio = track;
    for (const packet of track.packets) {
      this.blocks.push({
        track: 2,
        timestampUs: Math.max(0, packet.timestampUs),
        durationUs: packet.durationUs,
        // Every Opus packet is independently decodable.
        keyframe: true,
        bytes: packet.bytes,
      });
    }
  }

  finish(): Blob {
    if (this.chunkCount === 0) return new Blob([]);
    const hasAudio = !!this.audio && this.audio.packets.length > 0;

    // The two encoders run independently, so sort their packets into a single
    // presentation timeline before writing clusters. At equal timestamps the
    // video keyframe goes first so a cluster starts on a decodable frame.
    const blocks = this.blocks.slice().sort((a, b) => {
      if (a.timestampUs !== b.timestampUs) return a.timestampUs - b.timestampUs;
      if (a.track !== b.track) return a.track - b.track;
      return Number(b.keyframe) - Number(a.keyframe);
    });

    const clusters: Uint8Array[] = [];
    let cluster: number[] = [];
    let clusterTimeMs = 0;
    let durationMs = 0;
    const flushCluster = () => {
      if (cluster.length === 0) return;
      clusters.push(
        element(
          0x1f43b675,
          concatBytes([
            uintElement(0xe7, clusterTimeMs),
            Uint8Array.from(cluster),
          ])
        )
      );
      cluster = [];
    };

    for (const block of blocks) {
      const timeMs = Math.max(0, Math.round(block.timestampUs / 1000));
      if (cluster.length === 0) {
        clusterTimeMs = timeMs;
      } else {
        const elapsedMs = timeMs - clusterTimeMs;
        // Start a new cluster at a video keyframe once ~5 s is full, and never
        // let the int16 relative timestamp overflow.
        if (
          (block.track === 1 && block.keyframe && elapsedMs >= 5000) ||
          elapsedMs > 30_000
        ) {
          flushCluster();
          clusterTimeMs = timeMs;
        }
      }
      const relative = Math.max(
        -32768,
        Math.min(32767, timeMs - clusterTimeMs)
      );
      const header = [
        0x80 | block.track, // track number as a one-byte EBML vint
        (relative >> 8) & 0xff,
        relative & 0xff,
        block.keyframe ? 0x80 : 0x00,
      ];
      cluster.push(
        ...element(
          0xa3,
          concatBytes([Uint8Array.from(header), block.bytes])
        )
      );
      const fallbackDurationUs =
        block.track === 1 ? 1_000_000 / PREVIEW_FPS : OPUS_FRAME_MS * 1000;
      const endUs =
        block.timestampUs +
        (block.durationUs && block.durationUs > 0
          ? block.durationUs
          : fallbackDurationUs);
      durationMs = Math.max(durationMs, endUs / 1000);
    }
    flushCluster();

    const ebml = element(
      0x1a45dfa3,
      concatBytes([
        uintElement(0x4286, 1), // EBMLVersion
        uintElement(0x42f7, 1), // EBMLReadVersion
        uintElement(0x42f2, 4), // EBMLMaxIDLength
        uintElement(0x42f3, 8), // EBMLMaxSizeLength
        stringElement(0x4282, 'webm'), // DocType
        uintElement(0x4287, 4), // DocTypeVersion
        uintElement(0x4285, 2), // DocTypeReadVersion
      ])
    );
    const info = element(
      0x1549a966,
      concatBytes([
        uintElement(0x2ad7b1, 1_000_000), // TimecodeScale (ns)
        stringElement(0x4d80, 'co-viewer-preview'),
        stringElement(0x5741, 'co-viewer-preview'),
        floatElement(0x4489, durationMs),
      ])
    );
    const video = element(
      0xe0,
      concatBytes([
        uintElement(0xb0, this.width),
        uintElement(0xba, this.height),
      ])
    );
    const videoTrack = element(
      0xae,
      concatBytes([
        uintElement(0xd7, 1), // TrackNumber
        uintElement(0x73c5, 1), // TrackUID
        uintElement(0x83, 1), // TrackType: video
        stringElement(0x86, 'V_VP8'),
        uintElement(0x23e383, Math.round(1_000_000_000 / PREVIEW_FPS)),
        video,
      ])
    );
    const trackEntries = [videoTrack];
    if (hasAudio && this.audio) {
      const audio = this.audio;
      const preSkip = Math.max(0, Math.round(audio.preSkipSamples));
      // Trust an encoder-provided CodecPrivate only when it really is an
      // OpusHead; otherwise synthesize one from the configured format.
      const codecPrivate =
        audio.codecPrivate && readOpusPreSkip(audio.codecPrivate) !== null
          ? audio.codecPrivate
          : makeOpusHead(audio.numberOfChannels, preSkip, audio.sampleRate);
      const audioSettings = element(
        0xe1,
        concatBytes([
          floatElement(0xb5, audio.sampleRate), // SamplingFrequency
          uintElement(0x9f, audio.numberOfChannels), // Channels
        ])
      );
      const audioTrack = element(
        0xae,
        concatBytes([
          uintElement(0xd7, 2), // TrackNumber
          uintElement(0x73c5, 2), // TrackUID
          uintElement(0x83, 2), // TrackType: audio
          stringElement(0x86, 'A_OPUS'),
          element(0x63a2, codecPrivate), // CodecPrivate (OpusHead)
          uintElement(0x56aa, Math.round((preSkip / 48_000) * 1e9)), // CodecDelay
          uintElement(0x56bb, 80_000_000), // SeekPreRoll: 80 ms
          uintElement(0x23e383, OPUS_FRAME_MS * 1_000_000), // DefaultDuration
          audioSettings,
        ])
      );
      trackEntries.push(audioTrack);
    }
    const tracks = element(0x1654ae6b, concatBytes(trackEntries));
    // Unknown-size Segment: 0x01FFFFFFFFFFFFFF.
    const segmentHeader = Uint8Array.from([
      0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ]);
    const parts: BlobPart[] = [
      ebml as unknown as BlobPart,
      segmentHeader as unknown as BlobPart,
      info as unknown as BlobPart,
      tracks as unknown as BlobPart,
      ...clusters.map((clusterPart) => clusterPart as unknown as BlobPart),
    ];
    return new Blob(parts, {
      type: hasAudio ? PREVIEW_AUDIO_MIME : PREVIEW_SILENT_MIME,
    });
  }
}

/** Build a 19-byte OpusHead identification header (mapping family 0). */
function makeOpusHead(
  numberOfChannels: number,
  preSkipSamples: number,
  sampleRate: number
): Uint8Array {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  head[8] = 1; // version
  head[9] = Math.max(1, Math.min(255, numberOfChannels));
  head[10] = preSkipSamples & 0xff;
  head[11] = (preSkipSamples >> 8) & 0xff;
  head[12] = sampleRate & 0xff;
  head[13] = (sampleRate >> 8) & 0xff;
  head[14] = (sampleRate >> 16) & 0xff;
  head[15] = (sampleRate >> 24) & 0xff;
  // Output gain (0) and channel mapping family (0).
  return head;
}

/** Extract the pre-skip from an encoder-provided OpusHead, if it is valid. */
function readOpusPreSkip(codecPrivate: Uint8Array | null): number | null {
  if (!codecPrivate || codecPrivate.length < 19) return null;
  const magic = new TextDecoder().decode(codecPrivate.subarray(0, 8));
  if (magic !== 'OpusHead') return null;
  return codecPrivate[10] | (codecPrivate[11] << 8);
}

function copyBufferSource(source: unknown): Uint8Array | null {
  if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0));
  if (ArrayBuffer.isView(source)) {
    const view = source as ArrayBufferView;
    return new Uint8Array(
      view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)
    );
  }
  return null;
}

function idBytes(id: number): Uint8Array {
  const bytes: number[] = [];
  let value = id;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return Uint8Array.from(bytes);
}

function sizeBytes(size: number): Uint8Array {
  if (size < 0x7f) return Uint8Array.from([0x80 | size]);
  if (size < 0x3fff) {
    return Uint8Array.from([0x40 | ((size >> 8) & 0x3f), size & 0xff]);
  }
  if (size < 0x1fffff) {
    return Uint8Array.from([
      0x20 | ((size >> 16) & 0x1f),
      (size >> 8) & 0xff,
      size & 0xff,
    ]);
  }
  return Uint8Array.from([
    0x10 | ((size >> 24) & 0x0f),
    (size >> 16) & 0xff,
    (size >> 8) & 0xff,
    size & 0xff,
  ]);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function element(id: number, payload: Uint8Array): Uint8Array {
  return concatBytes([idBytes(id), sizeBytes(payload.length), payload]);
}

function uintElement(id: number, value: number): Uint8Array {
  const bytes: number[] = [];
  let v = Math.max(0, Math.floor(value));
  do {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  } while (v > 0);
  return element(id, Uint8Array.from(bytes));
}

function floatElement(id: number, value: number): Uint8Array {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value);
  return element(id, new Uint8Array(buffer));
}

function stringElement(id: number, value: string): Uint8Array {
  return element(id, new TextEncoder().encode(value));
}

/**
 * The tiny muxer only writes a V_VP8 track, so only advertise VP8. A browser
 * that cannot encode VP8 simply gets no preview (full-file path).
 */
function mimeOrder(_mimeType: string): string[] {
  return ['vp8'];
}

/**
 * Decode with the browser's <video> element, scale each presented frame on a
 * canvas and encode it with WebCodecs VideoEncoder. Playback is accelerated
 * (8x) to aim for faster-than-realtime conversion; the encoded timestamps
 * preserve the real duration, so the preview still plays at normal speed.
 */
interface VideoDecoderLike {
  close(): void;
}

type DecoderCtor = {
  new (init: {
    output: (frame: unknown) => void;
    error: (error: unknown) => void;
  }): VideoDecoderLike;
  isConfigSupported?: (config: Record<string, unknown>) => Promise<{
    supported?: boolean;
  }>;
};

/**
 * Probe the source codec through the WebCodecs decoder API. The actual frame
 * pull uses the media element as the demuxer/decoder (no MP4/WebM demuxer
 * dependency), but a browser that cannot decode the source codec via WebCodecs
 * is treated as unsupported so the full #81 path is used instead.
 */
async function canDecodeWithWebCodecs(meta: LocalMediaMeta): Promise<boolean> {
  const Decoder = (globalThis as unknown as { VideoDecoder: DecoderCtor })
    .VideoDecoder;
  const codec = meta.mimeType.includes('webm') ? 'vp8' : 'avc1.42E01E';
  try {
    if (typeof Decoder.isConfigSupported === 'function') {
      const support = await Decoder.isConfigSupported({ codec });
      if (support && support.supported === false) return false;
    }
    const probe = new Decoder({
      output: () => {},
      error: () => {},
    });
    probe.close();
    return true;
  } catch {
    return false;
  }
}

interface DecodedAudioBufferLike {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration?: number;
  getChannelData(channel: number): Float32Array;
}

type OfflineAudioContextCtor = new (
  numberOfChannels: number,
  length: number,
  sampleRate: number
) => {
  readonly sampleRate?: number;
  decodeAudioData(data: ArrayBuffer): Promise<DecodedAudioBufferLike>;
};

interface DecodedPreviewAudio {
  sampleRate: number;
  numberOfChannels: number;
  channels: Float32Array[];
  length: number;
}

/** Linear resample; only used when the browser did not already resample. */
function resampleChannel(
  input: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const length = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(length);
  const ratio = fromRate / toRate;
  for (let i = 0; i < length; i += 1) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(input.length - 1, left + 1);
    const fraction = position - left;
    out[i] = input[left] * (1 - fraction) + input[right] * fraction;
  }
  return out;
}

function getOfflineAudioContextCtor(): OfflineAudioContextCtor | null {
  const scope = globalThis as unknown as {
    OfflineAudioContext?: unknown;
    webkitOfflineAudioContext?: unknown;
  };
  const Ctor = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  return typeof Ctor === 'function' ? (Ctor as OfflineAudioContextCtor) : null;
}

/**
 * Decode the source's audio to 48 kHz PCM with Web Audio. Returns null when
 * the browser cannot decode the file's audio (including video-only files),
 * which the caller treats as "use the silent preview".
 */
async function decodePreviewAudio(
  file: File,
  durationSec: number,
  signal?: AbortSignal
): Promise<DecodedPreviewAudio | null> {
  if (!shouldDecodePreviewAudio(file.size, durationSec)) return null;
  if (signal?.aborted) return null;
  const Offline = getOfflineAudioContextCtor();
  if (!Offline) return null;
  let buffer: DecodedAudioBufferLike;
  try {
    const context = new Offline(2, 1, OPUS_SAMPLE_RATE);
    if (signal?.aborted) return null;
    const encoded = await file.arrayBuffer();
    if (signal?.aborted) return null;
    buffer = await context.decodeAudioData(encoded);
  } catch {
    return null;
  }
  if (!buffer || !buffer.length) return null;

  const sourceChannels = Math.max(1, buffer.numberOfChannels || 1);
  let raw: Float32Array[];
  if (sourceChannels <= 2) {
    raw = [];
    for (let ch = 0; ch < sourceChannels; ch += 1) {
      raw.push(buffer.getChannelData(ch));
    }
  } else {
    // Simple downmix for >2 channels: keep L/R, fold the centre and surround
    // channels into both sides, then clamp. Good enough for a 240p preview.
    const left = Float32Array.from(buffer.getChannelData(0));
    const right = Float32Array.from(buffer.getChannelData(1));
    for (let ch = 2; ch < sourceChannels; ch += 1) {
      const extra = buffer.getChannelData(ch);
      const gain = ch === 2 ? 0.707 : 0.5;
      for (let i = 0; i < left.length; i += 1) {
        left[i] += extra[i] * gain;
        right[i] += extra[i] * gain;
      }
    }
    for (let i = 0; i < left.length; i += 1) {
      left[i] = Math.max(-1, Math.min(1, left[i]));
      right[i] = Math.max(-1, Math.min(1, right[i]));
    }
    raw = [left, right];
  }

  const sourceRate = buffer.sampleRate || OPUS_SAMPLE_RATE;
  const channels = raw.map((data) =>
    sourceRate === OPUS_SAMPLE_RATE
      ? data
      : resampleChannel(data, sourceRate, OPUS_SAMPLE_RATE)
  );
  let length = Math.min(...channels.map((data) => data.length));
  if (Number.isFinite(durationSec) && durationSec > 0) {
    length = Math.min(
      length,
      Math.max(0, Math.floor(durationSec * OPUS_SAMPLE_RATE))
    );
  }
  if (length <= 0) return null;
  if (channels.some((data) => data.length !== length)) {
    for (let ch = 0; ch < channels.length; ch += 1) {
      channels[ch] = channels[ch].subarray(0, length);
    }
  }
  return {
    sampleRate: OPUS_SAMPLE_RATE,
    numberOfChannels: channels.length,
    channels,
    length,
  };
}

/**
 * Encode the decoded PCM to Opus with WebCodecs. Returns null on any failure
 * (missing APIs, unsupported config, decode error, encoder error, abort).
 */
async function encodePreviewAudio(
  file: File,
  durationSec: number,
  signal: AbortSignal
): Promise<PreviewAudioTrack | null> {
  if (!isAudioEncodingAvailable()) return null;
  if (signal.aborted) return null;
  const scope = globalThis as unknown as {
    AudioEncoder: AudioEncoderCtor;
    AudioData: AudioDataCtor;
  };
  const Encoder = scope.AudioEncoder;
  const Data = scope.AudioData;
  const decoded = await decodePreviewAudio(file, durationSec, signal);
  if (!decoded || signal.aborted) return null;

  const config = {
    codec: 'opus',
    sampleRate: decoded.sampleRate,
    numberOfChannels: decoded.numberOfChannels,
    bitrate: OPUS_BITRATE,
  };
  try {
    const support = await Encoder.isConfigSupported?.(config);
    if (support && support.supported === false) return null;
  } catch {
    return null;
  }
  if (signal.aborted) return null;

  const packets: PreviewAudioPacket[] = [];
  let codecPrivate: Uint8Array | null = null;
  let encoderError: unknown = null;
  let encoder: AudioEncoderLike;
  try {
    encoder = new Encoder({
      output: (chunk, metadata) => {
        if (signal.aborted || encoderError) return;
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes.buffer);
        packets.push({
          timestampUs: Math.max(0, chunk.timestamp),
          durationUs: chunk.duration,
          bytes,
        });
        if (!codecPrivate) {
          codecPrivate = copyBufferSource(
            metadata?.decoderConfig?.description
          );
        }
      },
      error: (error) => {
        encoderError = error;
      },
    });
  } catch {
    return null;
  }

  let closed = false;
  const closeEncoder = () => {
    if (closed) return;
    closed = true;
    try {
      encoder.close();
    } catch {
      // ignore
    }
  };
  const onAbort = () => {
    encoderError = encoderError ?? new Error('preview audio aborted');
    closeEncoder();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    encoder.configure(config);
    const frameSamples = Math.max(
      1,
      Math.round((decoded.sampleRate * OPUS_FRAME_MS) / 1000)
    );
    for (let offset = 0; offset < decoded.length; offset += frameSamples) {
      if (signal.aborted || encoderError) break;
      const frames = Math.min(frameSamples, decoded.length - offset);
      const planar = new Float32Array(frames * decoded.numberOfChannels);
      for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
        planar.set(
          decoded.channels[ch].subarray(offset, offset + frames),
          ch * frames
        );
      }
      const audioData = new Data({
        format: 'f32-planar',
        sampleRate: decoded.sampleRate,
        numberOfFrames: frames,
        numberOfChannels: decoded.numberOfChannels,
        timestamp: Math.round((offset / decoded.sampleRate) * 1_000_000),
        data: planar,
      });
      try {
        encoder.encode(audioData);
      } finally {
        audioData.close?.();
      }
      if ((encoder.encodeQueueSize ?? 0) > 64) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    await encoder.flush();
  } catch {
    return null;
  } finally {
    signal.removeEventListener('abort', onAbort);
    closeEncoder();
  }

  if (encoderError || signal.aborted || packets.length === 0) return null;
  const preSkip =
    readOpusPreSkip(codecPrivate) ?? DEFAULT_OPUS_PRE_SKIP;
  return {
    sampleRate: decoded.sampleRate,
    numberOfChannels: decoded.numberOfChannels,
    preSkipSamples: preSkip,
    codecPrivate,
    packets,
  };
}

async function renderPreviewWithWebCodecs(
  file: File,
  meta: LocalMediaMeta,
  target: { width: number; height: number },
  signal: AbortSignal
): Promise<Blob | null> {
  if (signal.aborted) return null;
  if (!isWebCodecsAvailable()) return null;
  if (!(await canDecodeWithWebCodecs(meta))) return null;
  if (signal.aborted) return null;
  const Encoder = (globalThis as unknown as { VideoEncoder: EncoderCtor })
    .VideoEncoder;
  const Frame = (globalThis as unknown as { VideoFrame: FrameCtor }).VideoFrame;

  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  video.src = url;
  // Aborting this cancels the optional audio encoder; the video preview does
  // not depend on it.
  const audioAbort = new AbortController();
  let encoder: VideoEncoderLike | null = null;
  let encoderClosed = false;
  let released = false;
  let frameCallbackId: number | null = null;

  const closeVideoEncoder = () => {
    if (!encoder || encoderClosed) return;
    encoderClosed = true;
    try {
      encoder.close();
    } catch {
      // ignore
    }
  };
  const releaseVideo = () => {
    if (released) return;
    released = true;
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore
    }
    URL.revokeObjectURL(url);
  };
  const cancelFrameCallback = () => {
    if (frameCallbackId == null) return;
    const cancel = (
      video as unknown as {
        cancelVideoFrameCallback?: (handle: number) => void;
      }
    ).cancelVideoFrameCallback;
    if (typeof cancel === 'function') {
      try {
        cancel.call(video, frameCallbackId);
      } catch {
        // ignore
      }
    }
    frameCallbackId = null;
  };
  // Stop decoding immediately when the caller's timeout wins the race. This
  // runs synchronously from `abort()` so no further frame is captured or
  // encoded, even while the render promise is still unwinding.
  const onAbort = () => {
    cancelFrameCallback();
    audioAbort.abort();
    closeVideoEncoder();
    releaseVideo();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    if (!(await waitForEvent(video, 'loadedmetadata', 10_000, signal))) {
      return null;
    }
    if (signal.aborted) return null;
    const sourceWidth = video.videoWidth || target.width;
    const sourceHeight = video.videoHeight || target.height;
    const dimensions = previewDimensions(sourceWidth, sourceHeight);
    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(dimensions.width, dimensions.height)
        : Object.assign(document.createElement('canvas'), dimensions);
    const ctx = (canvas as HTMLCanvasElement).getContext('2d');
    if (!ctx) return null;

    const videoDuration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : meta.durationSec;
    // Start audio decoding/encoding alongside the 8x video pass. It is only
    // awaited briefly after the video finishes, so slow audio costs at most a
    // short delay and never turns into an unsupported preview.
    const audioPromise =
      canMuxPreviewAudio() && isAudioEncodingAvailable()
        ? encodePreviewAudio(file, videoDuration, audioAbort.signal).catch(
            () => null
          )
        : Promise.resolve(null);

    const writer = new WebMWriter(dimensions.width, dimensions.height);
    let encoderError: unknown = null;
    encoder = new Encoder({
      output: (chunk) => writer.addChunk(chunk),
      error: (error) => {
        encoderError = error;
      },
    });
    let configured = false;
    for (const codec of mimeOrder(meta.mimeType)) {
      try {
        const support = await (
          Encoder as unknown as {
            isConfigSupported?: (config: Record<string, unknown>) => Promise<{
              supported?: boolean;
            }>;
          }
        ).isConfigSupported?.({
          codec,
          width: dimensions.width,
          height: dimensions.height,
          bitrate: PREVIEW_BITRATE,
          framerate: PREVIEW_FPS,
        });
        if (signal.aborted) return null;
        if (support && support.supported === false) continue;
        encoder.configure({
          codec,
          width: dimensions.width,
          height: dimensions.height,
          bitrate: PREVIEW_BITRATE,
          framerate: PREVIEW_FPS,
          latencyMode: 'realtime',
        });
        configured = true;
        break;
      } catch {
        // Try the next codec.
      }
    }
    if (!configured || signal.aborted) {
      return null;
    }

    let nextTimestamp = 0;
    const captureFrame = () => {
      const activeEncoder = encoder;
      if (!activeEncoder || signal.aborted || encoderClosed || encoderError) return;
      (ctx as CanvasRenderingContext2D).drawImage(
        video,
        0,
        0,
        dimensions.width,
        dimensions.height
      );
      const timestamp = Math.max(
        nextTimestamp,
        Math.round((video.currentTime || 0) * 1_000_000)
      );
      nextTimestamp = timestamp + 1;
      const frame = new Frame(canvas as unknown as CanvasImageSource, {
        timestamp,
        duration: Math.round(1_000_000 / PREVIEW_FPS),
      });
      activeEncoder.encode(frame, {
        keyFrame: writer.framesEncoded % PREVIEW_FPS === 0,
      });
      frame.close();
    };

    video.playbackRate = 8;
    if (signal.aborted) return null;
    await video.play();
    if (signal.aborted) return null;
    const requestFrame = (
      video as unknown as {
        requestVideoFrameCallback?: (cb: () => void) => number;
      }
    ).requestVideoFrameCallback;
    if (typeof requestFrame === 'function') {
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer != null) clearTimeout(timer);
          signal.removeEventListener('abort', onLoopAbort);
          resolve();
        };
        const onLoopAbort = () => finish();
        const onFrame = () => {
          if (settled) return;
          if (signal.aborted || encoderError) {
            finish();
            return;
          }
          captureFrame();
          if (video.ended || encoderError || signal.aborted) {
            finish();
            return;
          }
          const handle = requestFrame.call(video, onFrame);
          if (signal.aborted) {
            cancelFrameCallback();
            finish();
          } else {
            frameCallbackId = handle;
          }
        };
        frameCallbackId = requestFrame.call(video, onFrame);
        timer = setTimeout(
          finish,
          Math.max(15_000, meta.durationSec * 1000)
        );
        signal.addEventListener('abort', onLoopAbort, { once: true });
        video.addEventListener(
          'ended',
          () => {
            finish();
          },
          { once: true }
        );
      });
    } else {
      // Older browsers: sample a frame every 250ms of media time.
      const step = 0.25;
      const duration = Number.isFinite(video.duration)
        ? video.duration
        : meta.durationSec;
      for (let t = 0; t < duration; t += step) {
        if (signal.aborted) break;
        video.currentTime = Math.min(t, Math.max(0, duration - 0.05));
        await waitForEvent(video, 'seeked', 2000, signal);
        if (signal.aborted) break;
        captureFrame();
      }
    }
    if (signal.aborted) return null;
    await encoder.flush();
    if (signal.aborted) return null;
    closeVideoEncoder();
    if (encoderError) return null;
    // Give already-running audio a short grace period. If it is not done,
    // abandon it and ship the silent preview rather than risk the timeout.
    const audio = await settleWithin(audioPromise, AUDIO_GRACE_MS);
    if (signal.aborted) return null;
    if (audio) {
      writer.addAudioTrack(audio);
    } else {
      audioAbort.abort();
    }
    return writer.finish();
  } catch {
    return null;
  } finally {
    signal.removeEventListener('abort', onAbort);
    audioAbort.abort();
    closeVideoEncoder();
    releaseVideo();
  }
}
