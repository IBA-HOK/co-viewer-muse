import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import type { LocalPlayerEvent, PlayerController } from '../types';

export interface UseLocalFilePlayerOptions {
  isRemoteSyncingRef: MutableRefObject<boolean>;
  onLocalEvent: (e: LocalPlayerEvent) => void;
  /** videoId -> object URL. Returns null while the file is not selected yet. */
  resolveUrl: (videoId: string) => string | null;
  /** Do not propagate END (duration did not match the host's metadata). */
  suppressEnd?: boolean;
}

export interface UseLocalFilePlayerResult extends PlayerController {
  ready: boolean;
  error: string | null;
  /** Autoplay was rejected by the browser; show a "tap to play" affordance. */
  needsGesture: boolean;
  /** The file ended while `suppressEnd` was active. */
  endedSuppressed: boolean;
  mediaRef: RefObject<HTMLVideoElement>;
}

/** A measured seek recovery stays relevant for this long. */
const SEEK_RECOVERY_TTL_MS = 120000;
/** Safety net for a load that never completes (no loadedmetadata / canplay). */
const LOAD_SUPPRESSION_MS = 8000;
/** Do not leave a queued play/pause echo armed forever. */
const COMMAND_SUPPRESSION_MS = 1200;
/** Do not leave a programmatic seek echo armed if `seeked` never arrives. */
const SEEK_ECHO_SUPPRESSION_MS = 2000;
/** A seek shorter than this cannot move the playhead enough to fire `seeked`. */
const SEEK_EPSILON_SECONDS = 0.01;

function describeMediaError(el: HTMLVideoElement): string {
  const code = el.error?.code;
  switch (code) {
    case 1:
      return '読み込みが中断されました。再受信してください。';
    case 2:
      return 'ネットワークエラーでファイルを読み込めませんでした。再選択してください。';
    case 3:
      return 'ファイルをデコードできませんでした。別の形式で再選択してください。';
    case 4:
      return 'この形式はブラウザで再生できません。別の形式で再選択してください。';
    default:
      return 'ファイルを再生できませんでした。再受信してください。';
  }
}

/**
 * `PlayerController` implementation for a user-selected local audio/video file.
 *
 * The file bytes never leave the device: each participant binds their own copy
 * through an object URL, while the existing SYNC_PING / drift-guard machinery
 * drives play / pause / seek exactly as it does for the embedded players.
 */
export function useLocalFilePlayer(
  opts: UseLocalFilePlayerOptions
): UseLocalFilePlayerResult {
  const mediaRef = useRef<HTMLVideoElement>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsGesture, setNeedsGesture] = useState(false);
  const [endedSuppressed, setEndedSuppressed] = useState(false);

  const loadedKeyRef = useRef<string | null>(null);
  // False until the media reports loadedmetadata / canplay (or errors). While
  // false, currentTime is a placeholder and must not be broadcast by sync.
  const positionReadyRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingPlayRef = useRef(false);
  const mountedRef = useRef(true);

  /**
   * Suppresses play / pause / seek echoes only until the media is ready.
   * Once `loadedmetadata` / `canplay` fires, user actions pass through.
   */
  const loadSuppressRef = useRef(false);
  const loadSuppressTimerRef = useRef<number | null>(null);
  /** Suppresses the echo of a remote play / pause command. */
  const commandSuppressRef = useRef(false);
  const commandSuppressTimerRef = useRef<number | null>(null);
  /** Suppresses only the `seeked` echo of a programmatic seek. */
  const seekEchoSuppressRef = useRef(false);
  const seekEchoTimerRef = useRef<number | null>(null);

  const seekingRef = useRef(false);
  /** Last observed playhead / playing state, kept across a URL swap. */
  const lastKnownTimeRef = useRef(0);
  const lastKnownPlayingRef = useRef(false);
  /**
   * A fatal media error already broadcast its single PAUSE. Set until a new
   * load / explicit play, so a repeated error or the browser's trailing
   * `pause` cannot PAUSE the room twice.
   */
  const errorPauseNotifiedRef = useRef(false);
  const seekStartedAtRef = useRef(0);
  const lastSeekRecoveryMsRef = useRef(0);
  const seekRecoveryAtRef = useRef(0);

  const clearLoadSuppression = useCallback(() => {
    if (loadSuppressTimerRef.current != null) {
      window.clearTimeout(loadSuppressTimerRef.current);
      loadSuppressTimerRef.current = null;
    }
    loadSuppressRef.current = false;
  }, []);

  const armLoadSuppression = useCallback((ms: number) => {
    loadSuppressRef.current = true;
    if (loadSuppressTimerRef.current != null) {
      window.clearTimeout(loadSuppressTimerRef.current);
    }
    loadSuppressTimerRef.current = window.setTimeout(() => {
      loadSuppressTimerRef.current = null;
      loadSuppressRef.current = false;
    }, ms);
  }, []);

  const clearCommandSuppression = useCallback(() => {
    if (commandSuppressTimerRef.current != null) {
      window.clearTimeout(commandSuppressTimerRef.current);
      commandSuppressTimerRef.current = null;
    }
    commandSuppressRef.current = false;
  }, []);

  const armCommandSuppression = useCallback((ms: number) => {
    commandSuppressRef.current = true;
    if (commandSuppressTimerRef.current != null) {
      window.clearTimeout(commandSuppressTimerRef.current);
    }
    commandSuppressTimerRef.current = window.setTimeout(() => {
      commandSuppressTimerRef.current = null;
      commandSuppressRef.current = false;
    }, ms);
  }, []);

  const clearSeekEchoSuppression = useCallback(() => {
    if (seekEchoTimerRef.current != null) {
      window.clearTimeout(seekEchoTimerRef.current);
      seekEchoTimerRef.current = null;
    }
    seekEchoSuppressRef.current = false;
  }, []);

  const armSeekEchoSuppression = useCallback((ms: number) => {
    seekEchoSuppressRef.current = true;
    if (seekEchoTimerRef.current != null) {
      window.clearTimeout(seekEchoTimerRef.current);
    }
    seekEchoTimerRef.current = window.setTimeout(() => {
      seekEchoTimerRef.current = null;
      seekEchoSuppressRef.current = false;
    }, ms);
  }, []);

  const clearSuppression = useCallback(() => {
    clearLoadSuppression();
    clearCommandSuppression();
    clearSeekEchoSuppression();
  }, [clearCommandSuppression, clearLoadSuppression, clearSeekEchoSuppression]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearLoadSuppression();
      clearCommandSuppression();
      clearSeekEchoSuppression();
    };
  }, [clearCommandSuppression, clearLoadSuppression, clearSeekEchoSuppression]);

  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;

    const emit = (event: LocalPlayerEvent) => {
      // commandSuppressRef only suppresses play/pause echoes: an unrelated
      // still-pending programmatic play must not swallow a user's seek.
      const commandEcho = event.kind !== 'SEEK' && commandSuppressRef.current;
      if (
        optsRef.current.isRemoteSyncingRef.current ||
        loadSuppressRef.current ||
        commandEcho
      ) {
        return;
      }
      optsRef.current.onLocalEvent(event);
    };

    const onLoadedMetadata = () => {
      if (!mountedRef.current) return;
      positionReadyRef.current = true;
      setReady(true);
      setError(null);
      const pending = pendingSeekRef.current;
      if (pending != null) {
        pendingSeekRef.current = null;
        // Applying the same position fires no `seeked`; arming suppression
        // would then swallow the user's next real seek.
        if (Math.abs((el.currentTime || 0) - pending) >= SEEK_EPSILON_SECONDS) {
          try {
            // Suppress only the `seeked` echo of this programmatic jump.
            armSeekEchoSuppression(SEEK_ECHO_SUPPRESSION_MS);
            el.currentTime = pending;
          } catch {
            clearSeekEchoSuppression();
          }
        }
      }
      // The media is ready: user play / pause must no longer be suppressed as
      // part of the load.
      clearLoadSuppression();
      // A play() issued while the file was still loading (e.g. a sync
      // correction that beat loadedmetadata) is replayed now.
      if (pendingPlayRef.current) {
        pendingPlayRef.current = false;
        // The replayed play is programmatic, so ignore its echo as well.
        armCommandSuppression(COMMAND_SUPPRESSION_MS);
        try {
          void (el.play() as Promise<void> | undefined)?.catch?.(
            (err: unknown) => {
              if (
                mountedRef.current &&
                (err as { name?: string })?.name === 'NotAllowedError'
              ) {
                setNeedsGesture(true);
              }
            }
          );
        } catch {
          // ignore
        }
      }
    };

    const onCanPlay = () => {
      if (!mountedRef.current) return;
      positionReadyRef.current = true;
      setReady(true);
      // Playback is usable; user play / pause is no longer a load echo.
      clearLoadSuppression();
    };

    const onPlay = () => {
      errorPauseNotifiedRef.current = false;
      lastKnownPlayingRef.current = true;
      setNeedsGesture(false);
      // Leaving the ended state by playing again clears the "ended" banner.
      if (mountedRef.current) setEndedSuppressed(false);
      emit({ kind: 'PLAY', currentTime: el.currentTime || 0 });
      clearCommandSuppression();
    };

    const onPause = () => {
      lastKnownPlayingRef.current = false;
      // The browser fires `pause` right after a fatal error. That stopped
      // state was already reported once by onError, so do not repeat it.
      if (errorPauseNotifiedRef.current) {
        clearCommandSuppression();
        return;
      }
      // `ended` fires after the final pause; do not report a spurious PAUSE.
      if (el.ended) return;
      emit({ kind: 'PAUSE', currentTime: el.currentTime || 0 });
      clearCommandSuppression();
    };

    const onTimeUpdate = () => {
      const t = el.currentTime;
      if (typeof t === 'number' && Number.isFinite(t)) lastKnownTimeRef.current = t;
    };

    const onSeeking = () => {
      seekingRef.current = true;
      seekStartedAtRef.current = Date.now();
      // A seek away from the ended position clears the banner, but the
      // `ended` event itself (which also reports seeking) must not.
      if (el.ended === false && mountedRef.current) setEndedSuppressed(false);
    };

    const onSeeked = () => {
      seekingRef.current = false;
      if (el.ended === false && mountedRef.current) setEndedSuppressed(false);
      if (seekStartedAtRef.current > 0) {
        lastSeekRecoveryMsRef.current = Math.max(
          0,
          Date.now() - seekStartedAtRef.current
        );
        seekRecoveryAtRef.current = Date.now();
        seekStartedAtRef.current = 0;
      }
      const wasProgrammaticSeek = seekEchoSuppressRef.current;
      clearSeekEchoSuppression();
      if (!wasProgrammaticSeek) {
        emit({ kind: 'SEEK', currentTime: el.currentTime || 0 });
      }
    };

    const onEnded = () => {
      seekingRef.current = false;
      lastKnownPlayingRef.current = false;
      clearSuppression();
      if (optsRef.current.suppressEnd) {
        if (mountedRef.current) setEndedSuppressed(true);
        return;
      }
      if (mountedRef.current) setEndedSuppressed(false);
      if (!optsRef.current.isRemoteSyncingRef.current) {
        optsRef.current.onLocalEvent({ kind: 'END' });
      }
    };

    const onError = () => {
      if (!mountedRef.current) return;
      // An error is a definitive stopped state; publish it so guests are not
      // left waiting for a position that will never arrive.
      positionReadyRef.current = true;
      // Only a player that had actually started playing needs to tell the
      // room it stopped. A load / decode failure before `play` must not emit.
      const wasPlaying =
        lastKnownPlayingRef.current || (!el.paused && !el.ended);
      if (wasPlaying && !errorPauseNotifiedRef.current) {
        errorPauseNotifiedRef.current = true;
        lastKnownPlayingRef.current = false;
        pendingPlayRef.current = false;
        const t = el.currentTime;
        const time =
          typeof t === 'number' && Number.isFinite(t)
            ? t
            : lastKnownTimeRef.current;
        lastKnownTimeRef.current = time;
        optsRef.current.onLocalEvent({ kind: 'PAUSE', currentTime: time });
      }
      setReady(false);
      setError(describeMediaError(el));
    };

    el.addEventListener('loadedmetadata', onLoadedMetadata);
    el.addEventListener('canplay', onCanPlay);
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('timeupdate', onTimeUpdate);
    el.addEventListener('seeking', onSeeking);
    el.addEventListener('seeked', onSeeked);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);

    return () => {
      el.removeEventListener('loadedmetadata', onLoadedMetadata);
      el.removeEventListener('canplay', onCanPlay);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('timeupdate', onTimeUpdate);
      el.removeEventListener('seeking', onSeeking);
      el.removeEventListener('seeked', onSeeked);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
      clearSuppression();
    };
  }, [
    armCommandSuppression,
    armSeekEchoSuppression,
    clearCommandSuppression,
    clearLoadSuppression,
    clearSeekEchoSuppression,
    clearSuppression,
  ]);

  const loadMedia = useCallback(
    (videoId: string) => {
      errorPauseNotifiedRef.current = false;
      const el = mediaRef.current;
      const url = optsRef.current.resolveUrl(videoId);
      if (!el || !url) {
        loadedKeyRef.current = null;
        positionReadyRef.current = false;
        setReady(false);
        setError(null);
        setEndedSuppressed(false);
        return;
      }
      const key = `${videoId}|${url}`;
      if (loadedKeyRef.current === key) return;
      const previousKey = loadedKeyRef.current;
      const previousVideoId = previousKey
        ? previousKey.slice(0, previousKey.indexOf('|'))
        : null;
      // A same-video URL replacement is the #83 preview -> full-quality swap
      // (or a manual re-bind). Keep the playhead and playing state instead of
      // restarting the item from 0.
      const isSameVideoSwap = previousVideoId === videoId;
      if (!isSameVideoSwap) {
        // A different item must not inherit the previous item's playhead or
        // playing state when its URL is later replaced.
        lastKnownTimeRef.current = 0;
        lastKnownPlayingRef.current = false;
      }
      const resumeAt =
        isSameVideoSwap && el.readyState >= 1
          ? el.currentTime > 0
            ? el.currentTime
            : lastKnownTimeRef.current
          : null;
      const resumePlaying =
        isSameVideoSwap &&
        ((!el.paused && !el.ended) || lastKnownPlayingRef.current);
      loadedKeyRef.current = key;
      positionReadyRef.current = false;
      setReady(false);
      setError(null);
      setEndedSuppressed(false);
      setNeedsGesture(false);
      pendingSeekRef.current = resumeAt;
      pendingPlayRef.current = resumePlaying;
      clearSuppression();
      armLoadSuppression(LOAD_SUPPRESSION_MS);
      try {
        el.src = url;
        el.load();
      } catch {
        setError('ファイルを読み込めませんでした。再受信してください。');
      }
    },
    [armLoadSuppression, clearSuppression]
  );

  const play = useCallback(() => {
    errorPauseNotifiedRef.current = false;
    const el = mediaRef.current;
    if (!el) return;
    if (el.readyState < 1) {
      pendingPlayRef.current = true;
      return;
    }
    // Already playing: no `play` event will fire, so arming an echo
    // suppression here would only swallow the user's next pause.
    const alreadyPlaying = !el.paused && !el.ended;
    if (!alreadyPlaying && optsRef.current.isRemoteSyncingRef.current) {
      armCommandSuppression(COMMAND_SUPPRESSION_MS);
    }
    try {
      const promise = el.play() as Promise<void> | undefined;
      if (promise && typeof promise.catch === 'function') {
        promise.catch((err: unknown) => {
          clearCommandSuppression();
          if (!mountedRef.current) return;
          if ((err as { name?: string })?.name === 'NotAllowedError') {
            setNeedsGesture(true);
          }
        });
      }
    } catch {
      // `play()` can throw synchronously when the source is not ready.
      clearCommandSuppression();
    }
  }, [armCommandSuppression, clearCommandSuppression]);

  const pause = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return;
    pendingPlayRef.current = false;
    // Already stopped: no `pause` event will fire, so do not leave an echo
    // suppression that would swallow the user's next play.
    if (!el.paused && !el.ended && optsRef.current.isRemoteSyncingRef.current) {
      armCommandSuppression(COMMAND_SUPPRESSION_MS);
    }
    try {
      el.pause();
    } catch {
      clearCommandSuppression();
    }
  }, [armCommandSuppression, clearCommandSuppression]);

  const seekTo = useCallback(
    (seconds: number) => {
      const el = mediaRef.current;
      if (!el) return;
      const target = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
      if (el.readyState < 1) {
        // Metadata is not available yet; apply once it is.
        pendingSeekRef.current = target;
        return;
      }
      // Seeking to the current position fires no `seeked`; arming suppression
      // would make the user's next seek disappear.
      if (Math.abs(el.currentTime - target) < SEEK_EPSILON_SECONDS) return;
      armSeekEchoSuppression(SEEK_ECHO_SUPPRESSION_MS);
      try {
        el.currentTime = target;
      } catch {
        pendingSeekRef.current = target;
        clearSeekEchoSuppression();
      }
    },
    [armSeekEchoSuppression, clearSeekEchoSuppression]
  );

  const getCurrentTime = useCallback(() => {
    const t = mediaRef.current?.currentTime;
    if (typeof t === 'number' && Number.isFinite(t)) {
      lastKnownTimeRef.current = t;
      return t;
    }
    return 0;
  }, []);

  const getIsPlaying = useCallback(() => {
    const el = mediaRef.current;
    return !!el && !el.paused && !el.ended;
  }, []);

  const isBuffering = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return false;
    return seekingRef.current || el.readyState < 3;
  }, []);

  const isPositionReady = useCallback(() => positionReadyRef.current, []);

  const getSeekRecoveryMs = useCallback(() => {
    const measuredAt = seekRecoveryAtRef.current;
    if (!measuredAt || Date.now() - measuredAt > SEEK_RECOVERY_TTL_MS) return 0;
    return lastSeekRecoveryMsRef.current;
  }, []);

  const setVolume = useCallback((volume: number) => {
    const el = mediaRef.current;
    if (!el) return;
    const v = Math.max(0, Math.min(100, Math.round(volume)));
    try {
      el.volume = v / 100;
    } catch {
      // ignore
    }
  }, []);

  const getVolume = useCallback(() => {
    const el = mediaRef.current;
    return el ? Math.round(el.volume * 100) : 100;
  }, []);

  return {
    ready,
    error,
    needsGesture,
    endedSuppressed,
    mediaRef,
    loadMedia,
    play,
    pause,
    seekTo,
    getCurrentTime,
    getIsPlaying,
    isPositionReady,
    isBuffering,
    getSeekRecoveryMs,
    setVolume,
    getVolume,
  };
}
