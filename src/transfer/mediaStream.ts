/**
 * MSE (MediaSource Extensions) progressive playback for a received local file.
 *
 * The file still travels over the existing dedicated DataConnection; this
 * module only turns the arriving chunks into a playable MediaSource object URL.
 * It deliberately knows nothing about the transfer protocol, so it can be unit
 * tested with a fake MediaSource / SourceBuffer.
 */

export interface MediaStreamSourceBufferLike {
  updating: boolean;
  appendBuffer(data: ArrayBuffer): void;
  abort(): void;
  addEventListener(type: string, listener: (event?: unknown) => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface MediaStreamMediaSourceLike {
  readyState: string;
  addSourceBuffer(mimeType: string): MediaStreamSourceBufferLike;
  endOfStream(): void;
  addEventListener(type: string, listener: (event?: unknown) => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface MediaSourceTypeChecker {
  isTypeSupported(mimeType: string): boolean;
}

/**
 * MSE is required, and the file's own MIME type must be one the receiver can
 * append. An empty MIME type is never treated as supported.
 */
export function isStreamingSupported(
  mimeType: string,
  mediaSource: MediaSourceTypeChecker | null = typeof MediaSource !== 'undefined'
    ? MediaSource
    : null
): boolean {
  if (!mimeType) return false;
  if (!mediaSource || typeof mediaSource.isTypeSupported !== 'function') {
    return false;
  }
  try {
    return mediaSource.isTypeSupported(mimeType);
  } catch {
    return false;
  }
}

export interface MediaStreamReceiverOptions {
  mimeType: string;
  /** Called once the SourceBuffer exists and the URL can be played. */
  onReady: (url: string, mediaSource: MediaStreamMediaSourceLike) => void;
  /** Called once when MSE fails; the transfer itself must keep going. */
  onError: (error?: unknown) => void;
  /** Test seams. Production uses the globals. */
  createMediaSource?: () => MediaStreamMediaSourceLike;
  createObjectURL?: (mediaSource: MediaStreamMediaSourceLike) => string;
  revokeObjectURL?: (url: string) => void;
  /** Safety net so FILE_END verification cannot hang on a stuck source. */
  finishTimeoutMs?: number;
}

export interface MediaStreamReceiver {
  readonly url: string;
  readonly ready: boolean;
  readonly aborted: boolean;
  readonly failed: boolean;
  append(data: ArrayBuffer): void;
  /** Wait for the append queue to drain, then call endOfStream(). */
  finish(): Promise<void>;
  /** Stop appending and release the object URL. Safe to call repeatedly. */
  abort(): void;
}

const DEFAULT_FINISH_TIMEOUT_MS = 5000;

function defaultCreateMediaSource(): MediaStreamMediaSourceLike {
  return new MediaSource() as unknown as MediaStreamMediaSourceLike;
}

function defaultCreateObjectURL(
  mediaSource: MediaStreamMediaSourceLike
): string {
  return URL.createObjectURL(mediaSource as unknown as MediaSource);
}

function defaultRevokeObjectURL(url: string): void {
  URL.revokeObjectURL(url);
}

/**
 * Create a receiver for one transfer. Returns null when a MediaSource cannot
 * be created (unsupported browser), in which case the caller falls back to the
 * whole-file Blob path.
 */
export function createMediaStreamReceiver(
  opts: MediaStreamReceiverOptions
): MediaStreamReceiver | null {
  const createMediaSource = opts.createMediaSource ?? defaultCreateMediaSource;
  const createObjectURL = opts.createObjectURL ?? defaultCreateObjectURL;
  const revokeObjectURL = opts.revokeObjectURL ?? defaultRevokeObjectURL;
  const finishTimeoutMs = opts.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS;

  let mediaSource: MediaStreamMediaSourceLike;
  let url: string;
  try {
    mediaSource = createMediaSource();
    url = createObjectURL(mediaSource);
  } catch {
    // No usable MediaSource: let the caller keep the plain Blob path.
    return null;
  }

  let sourceBuffer: MediaStreamSourceBufferLike | null = null;
  let sourceOpen = false;
  let readyNotified = false;
  let aborted = false;
  let failed = false;
  let ended = false;
  let finishRequested = false;
  let urlRevoked = false;
  let finishTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveFinish: (() => void) | null = null;

  const queue: ArrayBuffer[] = [];

  const resolveFinishOnce = () => {
    if (finishTimer != null) {
      clearTimeout(finishTimer);
      finishTimer = null;
    }
    const resolve = resolveFinish;
    resolveFinish = null;
    resolve?.();
  };

  const revokeUrlOnce = () => {
    if (urlRevoked) return;
    urlRevoked = true;
    try {
      revokeObjectURL(url);
    } catch {
      // ignore
    }
  };

  const detachSourceBuffer = () => {
    const buffer = sourceBuffer;
    sourceBuffer = null;
    if (!buffer) return;
    try {
      buffer.removeEventListener('updateend', onUpdateEnd);
      buffer.removeEventListener('error', onSourceBufferError);
    } catch {
      // ignore
    }
  };

  const fail = (error?: unknown) => {
    if (aborted || failed) return;
    failed = true;
    queue.length = 0;
    try {
      sourceBuffer?.abort();
    } catch {
      // ignore
    }
    detachSourceBuffer();
    revokeUrlOnce();
    resolveFinishOnce();
    opts.onError(error);
  };

  const pump = () => {
    if (aborted || failed) return;
    if (!sourceOpen || !sourceBuffer) return;
    if (sourceBuffer.updating) return;

    const next = queue.shift();
    if (next) {
      try {
        sourceBuffer.appendBuffer(next);
      } catch (error) {
        fail(error);
      }
      return;
    }

    if (finishRequested && !ended) {
      ended = true;
      try {
        if (mediaSource.readyState === 'open') mediaSource.endOfStream();
      } catch (error) {
        fail(error);
        return;
      }
      resolveFinishOnce();
    }
  };

  function onUpdateEnd() {
    pump();
  }

  function onSourceBufferError(event?: unknown) {
    fail(event);
  }

  function onSourceOpen() {
    mediaSource.removeEventListener('sourceopen', onSourceOpen);
    if (aborted || failed) return;
    try {
      sourceBuffer = mediaSource.addSourceBuffer(opts.mimeType);
    } catch (error) {
      fail(error);
      return;
    }
    sourceBuffer.addEventListener('updateend', onUpdateEnd);
    sourceBuffer.addEventListener('error', onSourceBufferError);
    sourceOpen = true;
    if (!readyNotified) {
      readyNotified = true;
      opts.onReady(url, mediaSource);
    }
    pump();
  }

  mediaSource.addEventListener('sourceopen', onSourceOpen);

  const receiver: MediaStreamReceiver = {
    url,
    get ready() {
      return readyNotified && !aborted && !failed;
    },
    get aborted() {
      return aborted;
    },
    get failed() {
      return failed;
    },
    append(data: ArrayBuffer) {
      if (aborted || failed || ended) return;
      if (!data || data.byteLength === 0) return;
      queue.push(data);
      pump();
    },
    finish() {
      if (finishRequested) {
        return new Promise<void>((resolve) => {
          if (ended || aborted || failed) {
            resolve();
            return;
          }
          const previous = resolveFinish;
          resolveFinish = () => {
            previous?.();
            resolve();
          };
        });
      }
      finishRequested = true;
      const promise = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });
      if (ended || aborted || failed) {
        resolveFinishOnce();
      } else {
        finishTimer = setTimeout(() => {
          finishTimer = null;
          // A stuck MediaSource must not block verification forever.
          if (!ended && !aborted && !failed) {
            try {
              if (mediaSource.readyState === 'open') {
                ended = true;
                mediaSource.endOfStream();
              }
            } catch {
              // ignore; verification will still decide the transfer
            }
          }
          resolveFinishOnce();
        }, finishTimeoutMs);
        pump();
      }
      return promise;
    },
    abort() {
      if (aborted) return;
      aborted = true;
      queue.length = 0;
      try {
        sourceBuffer?.abort();
      } catch {
        // ignore
      }
      detachSourceBuffer();
      try {
        mediaSource.removeEventListener('sourceopen', onSourceOpen);
      } catch {
        // ignore
      }
      revokeUrlOnce();
      resolveFinishOnce();
    },
  };

  return receiver;
}
