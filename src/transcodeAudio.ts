/**
 * Local audio transcoding to MP3.
 *
 * Some audio formats (notably .m4a/AAC, depending on the browser and the
 * exact codec inside) cannot be played by the <video> element co-viewer uses
 * for local files, even though Web Audio can decode them. When such a file
 * is picked, decode it to PCM with `decodeAudioData` and re-encode it as
 * MP3 (128 kbps) entirely on this device, so the host, the file transfer,
 * and every guest all deal with a format every browser can play.
 *
 * The MP3 encoder (lamejs) is loaded lazily so it only costs bandwidth for
 * users who actually pick a file that needs conversion.
 */

/** Encoded source cap: decodeAudioData needs the whole file in memory. */
export const MAX_TRANSCODE_BYTES = 128 * 1024 * 1024;
/**
 * Decoded PCM cap. Stereo float32 at 44.1 kHz is ~0.35 MB/s, so 20 minutes
 * is already ~420 MB of PCM; longer sources are rejected with a clear error
 * instead of risking an OOM crash.
 */
export const MAX_TRANSCODE_DURATION_SEC = 20 * 60;

const MP3_BITRATE_KBPS = 128;
const MP3_SAMPLE_RATE = 44_100;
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
  const context = new Offline(2, 1, MP3_SAMPLE_RATE);
  try {
    return await context.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error(
      'この音声形式はブラウザでデコードできないため、MP3に変換できませんでした'
    );
  }
}

/**
 * Transcode an audio file to a 128 kbps MP3 File, locally. Throws with a
 * user-facing Japanese message when the file is too large/long or the
 * browser cannot decode it.
 */
export async function transcodeAudioToMp3(
  file: File,
  options: TranscodeOptions = {}
): Promise<File> {
  if (file.size > MAX_TRANSCODE_BYTES) {
    throw new Error(
      'ファイルが大きすぎるためMP3に変換できません（128MBまで）'
    );
  }
  const decoded = await (options.decode ?? decodeWithWebAudio)(file);
  if (!decoded || decoded.length <= 0) {
    throw new Error('音声データを読み取れませんでした');
  }
  const durationSec =
    decoded.duration > 0
      ? decoded.duration
      : decoded.length / (decoded.sampleRate || MP3_SAMPLE_RATE);
  if (durationSec > MAX_TRANSCODE_DURATION_SEC) {
    throw new Error(
      '再生時間が長すぎるためMP3に変換できません（20分まで）'
    );
  }

  const channels = downmixToStereo(decoded);
  const sampleRate = decoded.sampleRate || MP3_SAMPLE_RATE;
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const encoder = new Mp3Encoder(channels.length, sampleRate, MP3_BITRATE_KBPS);

  const parts: Uint8Array[] = [];
  const total = decoded.length;
  let chunkIndex = 0;
  for (let offset = 0; offset < total; offset += ENCODE_CHUNK_SAMPLES) {
    const frames = Math.min(ENCODE_CHUNK_SAMPLES, total - offset);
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
    options.onProgress?.(Math.min(1, (offset + frames) / total));
    if (chunkIndex % YIELD_EVERY_CHUNKS === 0) {
      // Keep the tab responsive during a long encode.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  const tail = encoder.flush();
  if (tail.length > 0) parts.push(Uint8Array.from(tail));
  if (parts.length === 0) {
    throw new Error('MP3への変換に失敗しました');
  }

  const base = file.name.replace(/\.[^./\\]+$/, '') || 'audio';
  return new File(parts as BlobPart[], `${base}.mp3`, {
    type: 'audio/mpeg',
    lastModified: Date.now(),
  });
}
