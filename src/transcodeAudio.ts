/**
 * Local audio transcoding to MP3.
 *
 * Some audio formats (notably .m4a/AAC, depending on the browser and the
 * exact codec inside) cannot be played by the <video> element co-viewer uses
 * for local files, even though Web Audio can decode them. When such a file
 * is picked, decode it to PCM with `decodeAudioData` and re-encode it as
 * Opus in WebM (128 kbps, WebCodecs `AudioEncoder`) entirely on this
 * device, so the host, the file transfer, and every guest all deal with an
 * open format browsers can play. Browsers without an Opus encoder fall
 * back to MP3 via lamejs (loaded lazily, so it only costs bandwidth for
 * users who actually pick a file that needs conversion).
 */

/** Encoded source cap: decodeAudioData needs the whole file in memory. */
export const MAX_TRANSCODE_BYTES = 128 * 1024 * 1024;
/**
 * Decoded PCM cap. Stereo float32 at 44.1 kHz is ~0.35 MB/s, so 20 minutes
 * is already ~420 MB of PCM; longer sources are rejected with a clear error
 * instead of risking an OOM crash.
 */
export const MAX_TRANSCODE_DURATION_SEC = 20 * 60;

const OPUS_BITRATE = 128_000;
/** Opus encodes at 48 kHz; decodeAudioData resamples the source to match. */
const DECODE_SAMPLE_RATE = 48_000;
const MP3_BITRATE_KBPS = 128;
/** Samples per encode call (a multiple of the 1152-sample MP3 frame). */
const ENCODE_CHUNK_SAMPLES = 1152 * 16;
/** Yield to the event loop this often so the UI stays responsive. */
const YIELD_EVERY_CHUNKS = 8;

const AUDIO_EXTENSIONS = new Set([
  'm4a',
  'aac',
  'flac',
  'ogg',
  'oga',
  'opus',
  'wav',
  'wave',
  'aif',
  'aiff',
  'amr',
  'wma',
  'caf',
  'mp2',
]);

/**
 * Formats whose browser playback is unreliable enough to always convert,
 * even when `canPlayType` claims support (e.g. .m4a may contain ALAC or
 * HE-AAC that the media element then refuses).
 */
const ALWAYS_TRANSCODE_EXTENSIONS = new Set(['m4a', 'aac', 'amr', 'wma', 'caf']);

const MIME_BY_EXTENSION: Record<string, string> = {
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  wave: 'audio/wav',
  aif: 'audio/aiff',
  aiff: 'audio/aiff',
  amr: 'audio/amr',
  wma: 'audio/x-ms-wma',
  caf: 'audio/x-caf',
  mp2: 'audio/mpeg',
};

export function audioFileExtension(fileName: string): string {
  const match = /\.([^./\\]+)$/.exec(fileName.trim());
  return match ? match[1].toLowerCase() : '';
}

/** True when the file looks like an audio-only file (by MIME or extension). */
export function isAudioLikeFile(file: { name: string; type: string }): boolean {
  if (file.type.startsWith('audio/')) return true;
  return AUDIO_EXTENSIONS.has(audioFileExtension(file.name));
}

function isMp3File(file: { name: string; type: string }): boolean {
  return file.type === 'audio/mpeg' || audioFileExtension(file.name) === 'mp3';
}

/**
 * Decide whether this audio file should be converted to MP3 before use.
 * MP3 itself never needs it; unreliable formats always convert; the rest
 * convert only when this browser says it cannot play them.
 */
export function needsAudioTranscode(
  file: { name: string; type: string },
  canPlayType: (mimeType: string) => string = defaultCanPlayType
): boolean {
  if (!isAudioLikeFile(file) || isMp3File(file)) return false;
  const ext = audioFileExtension(file.name);
  if (ALWAYS_TRANSCODE_EXTENSIONS.has(ext)) return true;
  const mimeType = file.type || MIME_BY_EXTENSION[ext] || '';
  if (!mimeType) return true;
  try {
    return canPlayType(mimeType) === '';
  } catch {
    return true;
  }
}

function defaultCanPlayType(mimeType: string): string {
  return document.createElement('audio').canPlayType(mimeType);
}

/** Convert one float sample in [-1, 1] to a 16-bit PCM sample. */
export function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
}

interface DecodedAudioLike {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration: number;
  getChannelData(channel: number): Float32Array;
}

type OfflineAudioContextCtor = new (
  numberOfChannels: number,
  length: number,
  sampleRate: number
) => {
  decodeAudioData(data: ArrayBuffer): Promise<DecodedAudioLike>;
};

function getOfflineAudioContextCtor(): OfflineAudioContextCtor | null {
  const scope = globalThis as unknown as {
    OfflineAudioContext?: unknown;
    webkitOfflineAudioContext?: unknown;
  };
  const Ctor = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  return typeof Ctor === 'function' ? (Ctor as OfflineAudioContextCtor) : null;
}

/** Downmix decoded PCM to mono/stereo channel arrays. */
export function downmixToStereo(buffer: DecodedAudioLike): Float32Array[] {
  const channels = Math.max(1, buffer.numberOfChannels || 1);
  if (channels === 1) return [buffer.getChannelData(0)];
  const left = Float32Array.from(buffer.getChannelData(0));
  const right = Float32Array.from(buffer.getChannelData(1));
  for (let ch = 2; ch < channels; ch += 1) {
    const extra = buffer.getChannelData(ch);
    const gain = ch === 2 ? 0.707 : 0.5;
    for (let i = 0; i < left.length; i += 1) {
      left[i] += extra[i] * gain;
      right[i] += extra[i] * gain;
    }
  }
  return [left, right];
}

export interface TranscodeOptions {
  /** Called with 0..1 encode progress. */
  onProgress?: (ratio: number) => void;
  /** Test seam: replace the Web Audio decode step. */
  decode?: (file: File) => Promise<DecodedAudioLike>;
}

async function decodeWithWebAudio(file: File): Promise<DecodedAudioLike> {
  const Offline = getOfflineAudioContextCtor();
  if (!Offline) {
    throw new Error('このブラウザでは音声変換を利用できません');
  }
  const context = new Offline(2, 1, DECODE_SAMPLE_RATE);
  try {
    return await context.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error(
      'この音声形式はブラウザでデコードできないため、変換できませんでした'
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Opus encoding (WebCodecs) + minimal audio-only WebM muxer                  */
/* -------------------------------------------------------------------------- */

interface EncodedAudioChunkLike {
  timestamp: number;
  duration: number | null;
  byteLength: number;
  copyTo(destination: ArrayBuffer): void;
}

interface AudioEncoderLike {
  configure(config: Record<string, unknown>): void;
  encode(data: unknown): void;
  flush(): Promise<void>;
  close(): void;
  readonly encodeQueueSize?: number;
}

type AudioEncoderCtor = {
  new (init: {
    output: (
      chunk: EncodedAudioChunkLike,
      metadata?: { decoderConfig?: { description?: unknown } }
    ) => void;
    error: (error: unknown) => void;
  }): AudioEncoderLike;
  isConfigSupported?: (config: Record<string, unknown>) => Promise<{
    supported?: boolean;
  }>;
};

type AudioDataCtor = new (init: {
  format: 'f32-planar';
  sampleRate: number;
  numberOfFrames: number;
  numberOfChannels: number;
  timestamp: number;
  data: Float32Array;
}) => { close?: () => void };

interface OpusPacket {
  timestampUs: number;
  durationUs: number | null;
  bytes: Uint8Array;
}

const OPUS_FRAME_MS = 20;
const DEFAULT_OPUS_PRE_SKIP = 312;

/** True when this browser can encode Opus with WebCodecs. */
export function isOpusEncodingAvailable(
  scope: { AudioEncoder?: unknown; AudioData?: unknown } = globalThis as {
    AudioEncoder?: unknown;
    AudioData?: unknown;
  }
): boolean {
  return (
    typeof scope.AudioEncoder === 'function' &&
    typeof scope.AudioData === 'function'
  );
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

/**
 * Encode PCM to Opus packets. Returns null when WebCodecs Opus encoding is
 * unavailable or fails, so the caller can fall back to MP3.
 */
async function encodeOpusPackets(
  channels: Float32Array[],
  sampleRate: number,
  totalFrames: number,
  onProgress?: (ratio: number) => void
): Promise<{ packets: OpusPacket[]; codecPrivate: Uint8Array | null } | null> {
  if (!isOpusEncodingAvailable()) return null;
  const scope = globalThis as unknown as {
    AudioEncoder: AudioEncoderCtor;
    AudioData: AudioDataCtor;
  };
  const config = {
    codec: 'opus',
    sampleRate,
    numberOfChannels: channels.length,
    bitrate: OPUS_BITRATE,
  };
  try {
    const support = await scope.AudioEncoder.isConfigSupported?.(config);
    if (support && support.supported === false) return null;
  } catch {
    return null;
  }

  const packets: OpusPacket[] = [];
  let codecPrivate: Uint8Array | null = null;
  let encoderError: unknown = null;
  let encoder: AudioEncoderLike;
  try {
    encoder = new scope.AudioEncoder({
      output: (chunk, metadata) => {
        if (encoderError) return;
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes.buffer);
        packets.push({
          timestampUs: Math.max(0, chunk.timestamp),
          durationUs: chunk.duration,
          bytes,
        });
        if (!codecPrivate) {
          codecPrivate = copyBufferSource(metadata?.decoderConfig?.description);
        }
      },
      error: (error) => {
        encoderError = error;
      },
    });
    encoder.configure(config);
  } catch {
    return null;
  }

  try {
    const frameSamples = Math.max(
      1,
      Math.round((sampleRate * OPUS_FRAME_MS) / 1000)
    );
    let chunkIndex = 0;
    for (let offset = 0; offset < totalFrames; offset += frameSamples) {
      if (encoderError) break;
      const frames = Math.min(frameSamples, totalFrames - offset);
      const planar = new Float32Array(frames * channels.length);
      for (let ch = 0; ch < channels.length; ch += 1) {
        planar.set(channels[ch].subarray(offset, offset + frames), ch * frames);
      }
      const audioData = new scope.AudioData({
        format: 'f32-planar',
        sampleRate,
        numberOfFrames: frames,
        numberOfChannels: channels.length,
        timestamp: Math.round((offset / sampleRate) * 1_000_000),
        data: planar,
      });
      try {
        encoder.encode(audioData);
      } finally {
        audioData.close?.();
      }
      chunkIndex += 1;
      onProgress?.(Math.min(1, (offset + frames) / totalFrames));
      if ((encoder.encodeQueueSize ?? 0) > 64 || chunkIndex % 256 === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    await encoder.flush();
  } catch {
    return null;
  } finally {
    try {
      encoder.close();
    } catch {
      // ignore
    }
  }
  if (encoderError || packets.length === 0) return null;
  return { packets, codecPrivate };
}

/* Minimal EBML writing, mirroring the preview muxer in transfer/preview.ts. */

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

/** Build a 19-byte OpusHead identification header (mapping family 0). */
function makeOpusHead(
  numberOfChannels: number,
  preSkipSamples: number,
  sampleRate: number
): Uint8Array {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  head[8] = 1;
  head[9] = Math.max(1, Math.min(255, numberOfChannels));
  head[10] = preSkipSamples & 0xff;
  head[11] = (preSkipSamples >> 8) & 0xff;
  head[12] = sampleRate & 0xff;
  head[13] = (sampleRate >> 8) & 0xff;
  head[14] = (sampleRate >> 16) & 0xff;
  head[15] = (sampleRate >> 24) & 0xff;
  return head;
}

function readOpusPreSkip(codecPrivate: Uint8Array | null): number | null {
  if (!codecPrivate || codecPrivate.length < 19) return null;
  const magic = new TextDecoder().decode(codecPrivate.subarray(0, 8));
  if (magic !== 'OpusHead') return null;
  return codecPrivate[10] | (codecPrivate[11] << 8);
}

/** Mux Opus packets into an audio-only WebM Blob (unknown-size Segment). */
export function muxOpusWebM(
  packets: OpusPacket[],
  numberOfChannels: number,
  sampleRate: number,
  codecPrivate: Uint8Array | null
): Blob {
  const sorted = packets
    .slice()
    .sort((a, b) => a.timestampUs - b.timestampUs);
  const clusters: Uint8Array[] = [];
  let cluster: number[] = [];
  let clusterTimeMs = 0;
  let durationMs = 0;
  const flushCluster = () => {
    if (cluster.length === 0) return;
    clusters.push(
      element(
        0x1f43b675,
        concatBytes([uintElement(0xe7, clusterTimeMs), Uint8Array.from(cluster)])
      )
    );
    cluster = [];
  };
  for (const packet of sorted) {
    const timeMs = Math.max(0, Math.round(packet.timestampUs / 1000));
    if (cluster.length === 0) {
      clusterTimeMs = timeMs;
    } else if (timeMs - clusterTimeMs > 20_000) {
      // Keep int16 relative timestamps comfortably in range.
      flushCluster();
      clusterTimeMs = timeMs;
    }
    const relative = Math.max(-32768, Math.min(32767, timeMs - clusterTimeMs));
    const header = Uint8Array.from([
      0x81, // track 1 as a one-byte EBML vint
      (relative >> 8) & 0xff,
      relative & 0xff,
      0x80, // keyframe: every Opus packet is independently decodable
    ]);
    cluster.push(...element(0xa3, concatBytes([header, packet.bytes])));
    const endUs =
      packet.timestampUs +
      (packet.durationUs && packet.durationUs > 0
        ? packet.durationUs
        : OPUS_FRAME_MS * 1000);
    durationMs = Math.max(durationMs, endUs / 1000);
  }
  flushCluster();

  const preSkip =
    readOpusPreSkip(codecPrivate) ?? DEFAULT_OPUS_PRE_SKIP;
  const opusHead =
    codecPrivate && readOpusPreSkip(codecPrivate) !== null
      ? codecPrivate
      : makeOpusHead(numberOfChannels, preSkip, sampleRate);

  const ebml = element(
    0x1a45dfa3,
    concatBytes([
      uintElement(0x4286, 1),
      uintElement(0x42f7, 1),
      uintElement(0x42f2, 4),
      uintElement(0x42f3, 8),
      stringElement(0x4282, 'webm'),
      uintElement(0x4287, 4),
      uintElement(0x4285, 2),
    ])
  );
  const info = element(
    0x1549a966,
    concatBytes([
      uintElement(0x2ad7b1, 1_000_000),
      stringElement(0x4d80, 'co-viewer-transcode'),
      stringElement(0x5741, 'co-viewer-transcode'),
      floatElement(0x4489, durationMs),
    ])
  );
  const audioSettings = element(
    0xe1,
    concatBytes([
      floatElement(0xb5, sampleRate),
      uintElement(0x9f, numberOfChannels),
    ])
  );
  const audioTrack = element(
    0xae,
    concatBytes([
      uintElement(0xd7, 1),
      uintElement(0x73c5, 1),
      uintElement(0x83, 2), // TrackType: audio
      stringElement(0x86, 'A_OPUS'),
      element(0x63a2, opusHead),
      uintElement(0x56aa, Math.round((preSkip / 48_000) * 1e9)),
      uintElement(0x56bb, 80_000_000),
      uintElement(0x23e383, OPUS_FRAME_MS * 1_000_000),
      audioSettings,
    ])
  );
  const tracks = element(0x1654ae6b, audioTrack);
  const segmentHeader = Uint8Array.from([
    0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  ]);
  const parts: BlobPart[] = [
    ebml as unknown as BlobPart,
    segmentHeader as unknown as BlobPart,
    info as unknown as BlobPart,
    tracks as unknown as BlobPart,
    ...clusters.map((part) => part as unknown as BlobPart),
  ];
  return new Blob(parts, { type: 'audio/webm;codecs=opus' });
}

/* -------------------------------------------------------------------------- */
/* MP3 fallback (browsers without WebCodecs Opus encoding)                    */
/* -------------------------------------------------------------------------- */

async function encodeMp3(
  channels: Float32Array[],
  sampleRate: number,
  totalFrames: number,
  onProgress?: (ratio: number) => void
): Promise<Uint8Array[]> {
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const encoder = new Mp3Encoder(channels.length, sampleRate, MP3_BITRATE_KBPS);
  const parts: Uint8Array[] = [];
  let chunkIndex = 0;
  for (let offset = 0; offset < totalFrames; offset += ENCODE_CHUNK_SAMPLES) {
    const frames = Math.min(ENCODE_CHUNK_SAMPLES, totalFrames - offset);
    const left = new Int16Array(frames);
    for (let i = 0; i < frames; i += 1) {
      left[i] = floatToInt16(channels[0][offset + i]);
    }
    let right: Int16Array | undefined;
    if (channels.length > 1) {
      right = new Int16Array(frames);
      for (let i = 0; i < frames; i += 1) {
        right[i] = floatToInt16(channels[1][offset + i]);
      }
    }
    const encoded = encoder.encodeBuffer(left, right);
    if (encoded.length > 0) parts.push(Uint8Array.from(encoded));
    chunkIndex += 1;
    onProgress?.(Math.min(1, (offset + frames) / totalFrames));
    if (chunkIndex % YIELD_EVERY_CHUNKS === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  const tail = encoder.flush();
  if (tail.length > 0) parts.push(Uint8Array.from(tail));
  return parts;
}

/**
 * Transcode an audio file locally to Opus/WebM (128 kbps), falling back to
 * MP3 when this browser has no WebCodecs Opus encoder. Throws with a
 * user-facing Japanese message when the file is too large/long or the
 * browser cannot decode it.
 */
export async function transcodeAudio(
  file: File,
  options: TranscodeOptions = {}
): Promise<File> {
  if (file.size > MAX_TRANSCODE_BYTES) {
    throw new Error('ファイルが大きすぎるため変換できません（128MBまで）');
  }
  const decoded = await (options.decode ?? decodeWithWebAudio)(file);
  if (!decoded || decoded.length <= 0) {
    throw new Error('音声データを読み取れませんでした');
  }
  const sampleRate = decoded.sampleRate || DECODE_SAMPLE_RATE;
  const durationSec =
    decoded.duration > 0 ? decoded.duration : decoded.length / sampleRate;
  if (durationSec > MAX_TRANSCODE_DURATION_SEC) {
    throw new Error('再生時間が長すぎるため変換できません（20分まで）');
  }

  const channels = downmixToStereo(decoded);
  const base = file.name.replace(/\.[^./\\]+$/, '') || 'audio';

  const opus = await encodeOpusPackets(
    channels,
    sampleRate,
    decoded.length,
    options.onProgress
  );
  if (opus) {
    const blob = muxOpusWebM(
      opus.packets,
      channels.length,
      sampleRate,
      opus.codecPrivate
    );
    return new File([blob], `${base}.webm`, {
      type: 'audio/webm;codecs=opus',
      lastModified: Date.now(),
    });
  }

  const parts = await encodeMp3(
    channels,
    sampleRate,
    decoded.length,
    options.onProgress
  );
  if (parts.length === 0) {
    throw new Error('音声の変換に失敗しました');
  }
  return new File(parts as BlobPart[], `${base}.mp3`, {
    type: 'audio/mpeg',
    lastModified: Date.now(),
  });
}
