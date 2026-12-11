import { useCallback, useEffect, useRef, useState } from 'react';
import type { MediaConnection } from 'peerjs';
import { RnnoiseWorkletNode, loadRnnoise } from '@sapphi-red/web-noise-suppressor';
import rnnoiseWorkletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import rnnoiseSimdWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import type { UsePeerResult } from './usePeer';
import type { UseRoomSyncResult } from './useRoomSync';
import { resolvePeerGain, toGainValue, type SavedMixerValues } from './voiceMixer';

export interface UseVoiceChatOptions {
  peer: UsePeerResult;
  roomSync: UseRoomSyncResult;
  isHost: boolean;
  myId: string | null;
}

export interface UseVoiceChatResult {
  inVc: boolean;
  muted: boolean;
  noiseCancel: boolean;
  noiseCancelAvailable: boolean;
  starting: boolean;
  error: string | null;
  remoteStreams: Record<string, MediaStream>;
  audioLevels: Record<string, number>;
  localLevel: number;
  hostStart: () => void;
  hostStop: () => void;
  guestJoin: () => void;
  leave: () => void;
  toggleMute: () => void;
  toggleNoiseCancel: () => void;
  setPeerVolume: (peerId: string, volume: number) => void;
  setMasterVolume: (volume: number) => void;
  getPeerVolume: (peerId: string) => number;
  getMasterVolume: () => number;
}

interface RemoteAnalyser {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  gain: GainNode;
}

interface PendingCall {
  call: MediaConnection;
  timer: number;
  onClose: () => void;
  onError: () => void;
}

/** How long an unverified media call may wait for its VC_PEER update. */
const PENDING_CALL_GRACE_MS = 5000;

/** Bounded backoff for re-issuing a media call that never established. */
const CALL_RETRY_BASE_MS = 1000;
const CALL_RETRY_MAX_MS = 10000;

interface InitialMixerVolumes {
  master: number;
  peers: Map<string, number>;
}

/**
 * Read the persisted mixer exactly once at hook creation so the gain nodes
 * start from the same values the mixer UI shows, not from a later effect.
 */
function loadInitialMixerVolumes(): InitialMixerVolumes {
  const peers = new Map<string, number>();
  let master = 1;
  try {
    const raw = localStorage.getItem('co-viewer:mixer');
    if (raw) {
      const saved = JSON.parse(raw) as unknown;
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        const values = saved as SavedMixerValues;
        if (typeof values.vcMaster === 'number' && Number.isFinite(values.vcMaster)) {
          master = toGainValue(values.vcMaster);
        }
        const savedPeers = values.vcPeers;
        if (savedPeers && typeof savedPeers === 'object' && !Array.isArray(savedPeers)) {
          for (const [peerId, volume] of Object.entries(savedPeers)) {
            if (typeof volume === 'number' && Number.isFinite(volume)) {
              peers.set(peerId, toGainValue(volume));
            }
          }
        }
      }
    }
  } catch {}
  return { master, peers };
}

/**
 * iOS (Safari / WKWebView = Brave・Chrome含む全iOSブラウザ) か否か。
 * iOS WebKit には「AudioContext.createMediaStreamDestination() の出力を
 * RTCPeerConnection に送ると無音になる」という長年の不具合がある。
 * そのため iOS では加工済みストリームを送らず生マイクを送る。
 */
function isIOSDevice(): boolean {
  try {
    const ua = navigator.userAgent || '';
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    // iPadOS 13+ は MacIntel と名乗る + タッチあり
    if (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Voice-chat orchestration over PeerJS media connections.
 *
 * Topology: a full mesh where every participant exchanges a 1:1 media call with
 * every other participant. To avoid double-calls between a pair, the peer with
 * the lexicographically greater id is the sole initiator; the smaller answers.
 * This is echo-free (you never receive your own mic) and needs no mixing.
 *
 * Local audio is routed through a stable MediaStreamDestination. The
 * noise-cancellation worklet is inserted/removed by rewiring the Web Audio graph
 * so the stream identity never changes — no re-negotiation required.
 *
 * Remote audio is played through the AudioContext destination (not a media
 * element) so it rides the WebRTC/voice audio path on mobile, keeping it
 * separate from the video iframe's media-element audio (speaker). Each remote
 * stream is also tapped by an AnalyserNode for per-user volume bars.
 */
export function useVoiceChat(opts: UseVoiceChatOptions): UseVoiceChatResult {
  const { peer, roomSync, isHost, myId } = opts;

  const [inVc, setInVc] = useState(false);
  const [muted, setMuted] = useState(false);
  const [noiseCancel, setNoiseCancel] = useState(false);
  const [noiseCancelAvailable, setNoiseCancelAvailable] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [audioLevels, setAudioLevels] = useState<Record<string, number>>({});
  const [localLevel, setLocalLevel] = useState(0);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const rawStreamRef = useRef<MediaStream | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const rnnoiseNodeRef = useRef<RnnoiseWorkletNode | null>(null);
  const destinationRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const localAnalyserRef = useRef<AnalyserNode | null>(null);
  const remoteAnalysersRef = useRef<Map<string, RemoteAnalyser>>(new Map());
  /** <audio> elements used when the Web Audio path is unavailable. */
  const fallbackAudioRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  /** Saved mixer values read once, before any gain node exists. */
  const initialMixerRef = useRef<InitialMixerVolumes | null>(null);
  if (initialMixerRef.current === null) {
    initialMixerRef.current = loadInitialMixerVolumes();
  }
  /** Per-peer mixer settings (0..1), kept even without a GainNode. */
  const peerVolumesRef = useRef<Map<string, number>>(initialMixerRef.current.peers);
  /** Master mixer setting (0..1), kept even without a GainNode. */
  const masterVolumeRef = useRef(initialMixerRef.current.master);
  const masterGainRef = useRef<GainNode | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const connectionsRef = useRef<Map<string, MediaConnection>>(new Map());
  /** Outgoing calls we initiated, so their failure can trigger a retry. */
  const outgoingCallsRef = useRef<Map<string, MediaConnection>>(new Map());
  /** Pending retry timers, one per peer. */
  const retryTimersRef = useRef<Map<string, number>>(new Map());
  /** Consecutive failed attempts per peer; reset once a stream arrives. */
  const retryAttemptsRef = useRef<Map<string, number>>(new Map());
  /** The call we answered per peer, so a replacement call can be answered too. */
  const answeredRef = useRef<Map<string, MediaConnection>>(new Map());
  /** Unverified incoming calls waiting for the peer to appear in vcPeers. */
  const pendingCallsRef = useRef<Map<string, PendingCall>>(new Map());
  const meterTimerRef = useRef<number | undefined>(undefined);
  /** Last levels published to React, quantized to the display unit (1%). */
  const lastPublishedLevelsRef = useRef<Record<string, number> | null>(null);
  const lastPublishedLocalLevelRef = useRef<number | null>(null);
  /** Serializes concurrent start attempts so getUserMedia/AudioContext are created once. */
  const startingPromiseRef = useRef<{ session: number; promise: Promise<boolean> } | null>(null);
  /** Incremented per start attempt and on leave/hostStop to cancel a pending start. */
  const startSessionRef = useRef(0);

  // Mirror state into refs for use inside stable (long-lived) callbacks.
  const inVcRef = useRef(false);
  const mutedRef = useRef(false);
  const noiseCancelRef = useRef(false);
  inVcRef.current = inVc;
  mutedRef.current = muted;
  noiseCancelRef.current = noiseCancel;

  const { vcPeers, broadcastVcPeer, setVcActive } = roomSync;
  const vcPeersRef = useRef<Set<string>>(vcPeers);
  vcPeersRef.current = vcPeers;

  const setRemoteStream = useCallback((peerId: string, stream: MediaStream) => {
    setRemoteStreams((prev) => ({ ...prev, [peerId]: stream }));
  }, []);

  /** Effective fallback volume: per-peer setting × master setting (0..1). */
  const fallbackVolume = useCallback(
    (peerId: string) =>
      Math.max(
        0,
        Math.min(1, (peerVolumesRef.current.get(peerId) ?? 1) * masterVolumeRef.current)
      ),
    []
  );

  /** Stop and release the fallback <audio> for a peer, if any. */
  const releaseFallbackAudio = useCallback((peerId: string) => {
    const audio = fallbackAudioRef.current.get(peerId);
    if (!audio) return;
    try {
      audio.pause();
    } catch {
      /* noop */
    }
    audio.srcObject = null;
    fallbackAudioRef.current.delete(peerId);
  }, []);

  /** Stop and release every fallback <audio>. */
  const releaseAllFallbackAudio = useCallback(() => {
    fallbackAudioRef.current.forEach((audio) => {
      try {
        audio.pause();
      } catch {
        /* noop */
      }
      audio.srcObject = null;
    });
    fallbackAudioRef.current.clear();
  }, []);

  /** Disconnect and drop every remote analysis node. */
  const releaseAllRemoteAnalysers = useCallback(() => {
    remoteAnalysersRef.current.forEach((entry) => {
      try {
        entry.source.disconnect();
      } catch {
        /* noop */
      }
      try {
        entry.analyser.disconnect();
      } catch {
        /* noop */
      }
      try {
        entry.gain.disconnect();
      } catch {
        /* noop */
      }
    });
    remoteAnalysersRef.current.clear();
  }, []);

  const removeRemoteStream = useCallback((peerId: string) => {
    const entry = remoteAnalysersRef.current.get(peerId);
    if (entry) {
      try {
        entry.source.disconnect();
      } catch {
        /* noop */
      }
      try {
        entry.analyser.disconnect();
      } catch {
        /* noop */
      }
      try {
        entry.gain.disconnect();
      } catch {
        /* noop */
      }
      remoteAnalysersRef.current.delete(peerId);
    }
    releaseFallbackAudio(peerId);
    setRemoteStreams((prev) => {
      if (!prev[peerId]) return prev;
      const next = { ...prev };
      delete next[peerId];
      return next;
    });
  }, [releaseFallbackAudio]);

  /**
   * Whether `call` is still the connection currently tracked for `peerId`.
   * A reconnect/renegotiation replaces the entry, so events from the old call
   * must not mutate state owned by the new connection.
   */
  const isCurrentConnection = useCallback(
    (peerId: string, call: MediaConnection) =>
      connectionsRef.current.get(peerId) === call,
    []
  );

  /** Clean up only when the closing/erroring call is still the tracked one. */
  const handleConnectionEnded = useCallback(
    (peerId: string, call: MediaConnection) => {
      if (!isCurrentConnection(peerId, call)) return;
      connectionsRef.current.delete(peerId);
      answeredRef.current.delete(peerId);
      removeRemoteStream(peerId);
    },
    [isCurrentConnection, removeRemoteStream]
  );

  /** Drop a peer's pending retry timer (the backoff attempt count is kept). */
  const clearPeerRetry = useCallback((peerId: string) => {
    const timer = retryTimersRef.current.get(peerId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      retryTimersRef.current.delete(peerId);
    }
  }, []);

  /** Drop every pending retry and reset all backoff counters. */
  const clearAllRetries = useCallback(() => {
    retryTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    retryTimersRef.current.clear();
    retryAttemptsRef.current.clear();
  }, []);

  /** A remote stream proved the connection works; restart the backoff. */
  const resetPeerRetry = useCallback(
    (peerId: string) => {
      clearPeerRetry(peerId);
      retryAttemptsRef.current.delete(peerId);
    },
    [clearPeerRetry]
  );

  // The retry timer and the outgoing-call wiring refer to each other; these
  // refs break the cycle while keeping both callbacks stable.
  const startOutgoingCallRef = useRef<(peerId: string) => void>(() => {});
  const scheduleRetryRef = useRef<(peerId: string) => void>(() => {});

  /**
   * Schedule a bounded-backoff redial for a peer we are the initiator for.
   * The retry is a no-op unless the VC is still active, the peer is still in
   * vcPeers, and no connection is currently registered.
   */
  const schedulePeerRetry = useCallback((peerId: string) => {
    if (!inVcRef.current || !vcPeersRef.current.has(peerId)) return;
    if (!localStreamRef.current) return;
    if (connectionsRef.current.has(peerId)) return;
    if (retryTimersRef.current.has(peerId)) return;
    const attempt = retryAttemptsRef.current.get(peerId) ?? 0;
    const delay = Math.min(
      CALL_RETRY_MAX_MS,
      CALL_RETRY_BASE_MS * Math.pow(2, attempt)
    );
    retryAttemptsRef.current.set(peerId, attempt + 1);
    const timer = window.setTimeout(() => {
      retryTimersRef.current.delete(peerId);
      startOutgoingCallRef.current(peerId);
    }, delay);
    retryTimersRef.current.set(peerId, timer);
  }, []);

  const handleOutgoingEnded = useCallback(
    (peerId: string, call: MediaConnection) => {
      if (!isCurrentConnection(peerId, call)) return;
      if (outgoingCallsRef.current.get(peerId) === call) {
        outgoingCallsRef.current.delete(peerId);
      }
      handleConnectionEnded(peerId, call);
      scheduleRetryRef.current(peerId);
    },
    [isCurrentConnection, handleConnectionEnded]
  );

  /** RMS level (0..1) from an analyser's time-domain data. */
  const readLevel = useCallback((analyser: AnalyserNode): number => {
    const buf = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buf.length);
    return Math.min(1, rms * 3);
  }, []);

  const attachFallback = useCallback(
    (peerId: string, stream: MediaStream) => {
      const prev = fallbackAudioRef.current.get(peerId);
      if (prev) {
        try {
          prev.pause();
        } catch {
          /* noop */
        }
        prev.srcObject = null;
      }
      const audio = document.createElement('audio');
      audio.srcObject = stream;
      (audio as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      audio.autoplay = true;
      audio.volume = fallbackVolume(peerId);
      fallbackAudioRef.current.set(peerId, audio);
      void audio.play().catch(() => {});
    },
    [fallbackVolume]
  );

  const attachRemote = useCallback(
    (peerId: string, stream: MediaStream) => {
      const ctx = audioCtxRef.current;
      if (!ctx) {
        attachFallback(peerId, stream);
        return;
      }
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      try {
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.3;
        const gain = ctx.createGain();
        const stored = peerVolumesRef.current.get(peerId);
        if (stored !== undefined) {
          gain.gain.value = stored;
        } else {
          let savedMixer: SavedMixerValues | null = null;
          try {
            const saved = localStorage.getItem('co-viewer:mixer');
            if (saved) savedMixer = JSON.parse(saved) as SavedMixerValues;
          } catch {}
          gain.gain.value = resolvePeerGain(savedMixer, peerId);
        }
        source.connect(analyser);
        analyser.connect(gain);
        const master = masterGainRef.current;
        if (master) gain.connect(master);
        else gain.connect(ctx.destination);
        const prev = remoteAnalysersRef.current.get(peerId);
        if (prev) {
          try { prev.source.disconnect(); } catch {}
          try { prev.analyser.disconnect(); } catch {}
          try { prev.gain.disconnect(); } catch {}
        }
        remoteAnalysersRef.current.set(peerId, { source, analyser, gain });
        // The Web Audio path now owns playback; stop any fallback element so
        // the same stream is not played twice.
        releaseFallbackAudio(peerId);
      } catch {
        attachFallback(peerId, stream);
      }
    },
    [attachFallback, releaseFallbackAudio]
  );

  const onRemoteStream = useCallback(
    (peerId: string, stream: MediaStream) => {
      setRemoteStream(peerId, stream);
      attachRemote(peerId, stream);
    },
    [setRemoteStream, attachRemote]
  );

  /** Call a peer we are responsible for dialing, unless one is already live. */
  const startOutgoingCall = useCallback(
    (peerId: string) => {
      if (!inVcRef.current || !vcPeersRef.current.has(peerId)) return;
      if (connectionsRef.current.has(peerId)) return;
      if (retryTimersRef.current.has(peerId)) return;
      const stream = localStreamRef.current;
      if (!stream) return;
      const call = peer.callPeer(peerId, stream);
      if (!call) {
        scheduleRetryRef.current(peerId);
        return;
      }
      outgoingCallsRef.current.set(peerId, call);
      connectionsRef.current.set(peerId, call);
      call.on('stream', (s: MediaStream) => {
        if (connectionsRef.current.get(peerId) !== call) return;
        resetPeerRetry(peerId);
        onRemoteStream(peerId, s);
      });
      call.on('close', () => handleOutgoingEnded(peerId, call));
      call.on('error', () => handleOutgoingEnded(peerId, call));
    },
    [peer, onRemoteStream, handleOutgoingEnded, resetPeerRetry]
  );

  startOutgoingCallRef.current = startOutgoingCall;
  scheduleRetryRef.current = schedulePeerRetry;

  /** Rewire the audio graph to enable/disable the RNNoise worklet in place. */
  const applyNoiseCancel = useCallback((on: boolean) => {
    const src = sourceNodeRef.current;
    const rn = rnnoiseNodeRef.current;
    const dest = destinationRef.current;
    if (!src || !dest) return;
    try {
      src.disconnect();
    } catch {
      /* noop */
    }
    try {
      rn?.disconnect();
    } catch {
      /* noop */
    }
    if (on && rn) {
      src.connect(rn);
      rn.connect(dest);
    } else {
      src.connect(dest);
    }
    // Preserve the local metering tap regardless of the send path.
    const la = localAnalyserRef.current;
    if (la) {
      try {
        src.connect(la);
      } catch {
        /* noop */
      }
    }
  }, []);

  const startMeter = useCallback(() => {
    if (meterTimerRef.current !== undefined) return;
    meterTimerRef.current = window.setInterval(() => {
      const prev = lastPublishedLevelsRef.current;
      const levels: Record<string, number> = {};
      let changed = false;
      remoteAnalysersRef.current.forEach((entry, peerId) => {
        // Quantize to the displayed unit so sub-1% fluctuations are ignored.
        const level = Math.round(readLevel(entry.analyser) * 100) / 100;
        levels[peerId] = level;
        if (!prev || prev[peerId] !== level) changed = true;
      });
      if (prev && Object.keys(prev).length !== Object.keys(levels).length) changed = true;
      if (changed) {
        lastPublishedLevelsRef.current = levels;
        setAudioLevels(levels);
      } else if (!prev) {
        // Remember the initial empty snapshot without re-publishing it.
        lastPublishedLevelsRef.current = levels;
      }

      const localAnalyser = localAnalyserRef.current;
      if (localAnalyser) {
        const localLevel = Math.round(readLevel(localAnalyser) * 100) / 100;
        if (localLevel !== lastPublishedLocalLevelRef.current) {
          lastPublishedLocalLevelRef.current = localLevel;
          setLocalLevel(localLevel);
        }
      }
    }, 100);
  }, [readLevel]);

  const stopMeter = useCallback(() => {
    if (meterTimerRef.current !== undefined) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = undefined;
    }
    lastPublishedLevelsRef.current = null;
    lastPublishedLocalLevelRef.current = null;
    setAudioLevels({});
    setLocalLevel(0);
  }, []);

  const ensureMedia = useCallback(async (session: number): Promise<boolean> => {
    if (localStreamRef.current) return true;
    setStarting(true);
    setError(null);

    let raw: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let src: MediaStreamAudioSourceNode | null = null;
    let dest: MediaStreamAudioDestinationNode | null = null;
    let localAnalyser: AnalyserNode | null = null;
    let master: GainNode | null = null;
    let rnnoise: RnnoiseWorkletNode | null = null;

    const cancelled = () => startSessionRef.current !== session;

    const cleanup = () => {
      raw?.getTracks().forEach((t) => t.stop());
      try {
        src?.disconnect();
      } catch {
        /* noop */
      }
      try {
        rnnoise?.disconnect();
      } catch {
        /* noop */
      }
      try {
        dest?.disconnect();
      } catch {
        /* noop */
      }
      try {
        localAnalyser?.disconnect();
      } catch {
        /* noop */
      }
      try {
        master?.disconnect();
      } catch {
        /* noop */
      }
      try {
        ctx?.close().catch(() => undefined);
      } catch {
        /* noop */
      }
      if (rawStreamRef.current === raw) rawStreamRef.current = null;
      if (sourceNodeRef.current === src) sourceNodeRef.current = null;
      if (rnnoiseNodeRef.current === rnnoise) rnnoiseNodeRef.current = null;
      if (destinationRef.current === dest) destinationRef.current = null;
      if (localAnalyserRef.current === localAnalyser) localAnalyserRef.current = null;
      if (masterGainRef.current === master) masterGainRef.current = null;
      if (audioCtxRef.current === ctx) audioCtxRef.current = null;
      if (localStreamRef.current === raw || localStreamRef.current === dest?.stream) {
        localStreamRef.current = null;
      }
    };

    try {
      raw = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
        video: false,
      });
      // A stop/leave may have happened while the permission prompt was open.
      if (cancelled()) {
        cleanup();
        return false;
      }
      rawStreamRef.current = raw;

      const useRawSend = isIOSDevice();

      ctx = new AudioContext();
      audioCtxRef.current = ctx;
      await ctx.resume();
      if (cancelled()) {
        cleanup();
        return false;
      }

      master = ctx.createGain();
      master.gain.value = masterVolumeRef.current;
      master.connect(ctx.destination);
      masterGainRef.current = master;

      src = ctx.createMediaStreamSource(raw);
      sourceNodeRef.current = src;
      dest = ctx.createMediaStreamDestination();
      destinationRef.current = dest;

      localAnalyser = ctx.createAnalyser();
      localAnalyser.fftSize = 256;
      src.connect(localAnalyser);
      localAnalyserRef.current = localAnalyser;

      if (useRawSend) {
        setNoiseCancelAvailable(false);
        noiseCancelRef.current = false;
        setNoiseCancel(false);
        try {
          src.connect(dest);
        } catch {}
        localStreamRef.current = raw;
      } else {
        let hasRn = false;
        try {
          const wasm = await loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl });
          if (cancelled()) {
            cleanup();
            return false;
          }
          await ctx.audioWorklet.addModule(rnnoiseWorkletUrl);
          if (cancelled()) {
            cleanup();
            return false;
          }
          rnnoise = new RnnoiseWorkletNode(ctx, {
            wasmBinary: wasm,
            maxChannels: 2,
          });
          rnnoiseNodeRef.current = rnnoise;
          hasRn = true;
        } catch {
          rnnoise = null;
          rnnoiseNodeRef.current = null;
          hasRn = false;
        }
        setNoiseCancelAvailable(hasRn);

        const wantNoise = hasRn;
        noiseCancelRef.current = wantNoise;
        setNoiseCancel(wantNoise);
        applyNoiseCancel(wantNoise);

        const sendStream = dest.stream;
        const liveTracks = sendStream.getAudioTracks().filter((t) => t.readyState === 'live');
        localStreamRef.current = liveTracks.length > 0 ? sendStream : raw;
      }
      raw.getAudioTracks().forEach((t) => {
        t.enabled = !mutedRef.current;
      });
      return true;
    } catch {
      // Always release anything acquired before the failure (mic tracks,
      // AudioContext, nodes) before reporting the error.
      cleanup();
      if (cancelled()) {
        return false;
      }
      setError('マイクの取得に失敗しました。権限を確認してください。');
      return false;
    } finally {
      // A stale attempt must not clear the flag for a newer start that is
      // still waiting on getUserMedia.
      if (startSessionRef.current === session) setStarting(false);
    }
  }, [applyNoiseCancel]);

  const answerPending = useCallback(() => {
    if (!inVcRef.current || !localStreamRef.current) return;
    if (audioCtxRef.current?.state === 'suspended') void audioCtxRef.current.resume().catch(() => {});
    connectionsRef.current.forEach((call, peerId) => {
      if (answeredRef.current.get(peerId) !== call) {
        try {
          call.answer(localStreamRef.current!);
          answeredRef.current.set(peerId, call);
        } catch {
          /* noop */
        }
      }
    });
  }, []);

  /** Remove a pending call from the wait list without closing it. */
  const takePendingCall = useCallback(
    (peerId: string, call: MediaConnection): MediaConnection | null => {
      const entry = pendingCallsRef.current.get(peerId);
      if (!entry || entry.call !== call) return null;
      pendingCallsRef.current.delete(peerId);
      window.clearTimeout(entry.timer);
      entry.call.off?.('close', entry.onClose);
      entry.call.off?.('error', entry.onError);
      return entry.call;
    },
    []
  );

  /** Drop and hang up a pending call (grace expired or the caller went away). */
  const discardPendingCall = useCallback(
    (peerId: string, call?: MediaConnection) => {
      const entry = pendingCallsRef.current.get(peerId);
      if (!entry || (call && entry.call !== call)) return;
      takePendingCall(peerId, entry.call);
      try {
        entry.call.close();
      } catch {
        /* noop */
      }
    },
    [takePendingCall]
  );

  const clearPendingCalls = useCallback(() => {
    Array.from(pendingCallsRef.current.keys()).forEach((peerId) =>
      discardPendingCall(peerId)
    );
  }, [discardPendingCall]);

  /** Verified calls share the connection registration and answer path. */
  const acceptIncomingCall = useCallback(
    (call: MediaConnection) => {
      const peerId = call.peer;
      const previous = connectionsRef.current.get(peerId);
      connectionsRef.current.set(peerId, call);
      if (previous && previous !== call) {
        // A re-negotiated/re-sent call replaces the old one for this peer.
        // Register the new call first so late events from the old call fail
        // the isCurrentConnection guard, then release the old stream/nodes and
        // hang up the old connection instead of leaking it.
        answeredRef.current.delete(peerId);
        removeRemoteStream(peerId);
        try {
          previous.close();
        } catch {
          /* noop */
        }
      }
      call.on('stream', (s: MediaStream) => {
        if (!isCurrentConnection(peerId, call)) return;
        onRemoteStream(peerId, s);
      });
      call.on('close', () => handleConnectionEnded(peerId, call));
      call.on('error', () => handleConnectionEnded(peerId, call));
      answerPending();
    },
    [isCurrentConnection, onRemoteStream, handleConnectionEnded, answerPending]
  );

  /** Keep an unverified call silent until vcPeers vouches for its sender. */
  const holdPendingCall = useCallback(
    (call: MediaConnection) => {
      const peerId = call.peer;
      discardPendingCall(peerId);
      const onClose = () => discardPendingCall(peerId, call);
      const onError = () => discardPendingCall(peerId, call);
      const timer = window.setTimeout(
        () => discardPendingCall(peerId, call),
        PENDING_CALL_GRACE_MS
      );
      pendingCallsRef.current.set(peerId, { call, timer, onClose, onError });
      call.on('close', onClose);
      call.on('error', onError);
    },
    [discardPendingCall]
  );

  /** Move pending calls whose sender has just joined the VC onto the normal path. */
  const promotePendingCalls = useCallback(() => {
    Array.from(pendingCallsRef.current.keys()).forEach((peerId) => {
      if (!vcPeersRef.current.has(peerId)) return;
      const entry = pendingCallsRef.current.get(peerId);
      if (!entry) return;
      const call = takePendingCall(peerId, entry.call);
      if (call) acceptIncomingCall(call);
    });
  }, [takePendingCall, acceptIncomingCall]);

  const joinInternal = useCallback(async (): Promise<{ started: boolean; session: number }> => {
    if (inVcRef.current) return { started: true, session: startSessionRef.current };
    const pending = startingPromiseRef.current;
    if (pending && pending.session === startSessionRef.current) {
      // A start for the current session is already waiting on getUserMedia;
      // share it instead of acquiring a second stream / AudioContext.
      return { started: await pending.promise, session: pending.session };
    }

    startSessionRef.current += 1;
    const session = startSessionRef.current;
    const task = (async () => {
      const ready = await ensureMedia(session);
      if (!ready || startSessionRef.current !== session) return false;
      setInVc(true);
      broadcastVcPeer(true);
      answerPending();
      startMeter();
      return true;
    })();
    startingPromiseRef.current = { session, promise: task };
    try {
      return { started: await task, session };
    } finally {
      if (startingPromiseRef.current?.promise === task) startingPromiseRef.current = null;
    }
  }, [ensureMedia, broadcastVcPeer, answerPending, startMeter]);

  const join = useCallback(async (): Promise<boolean> => {
    const { started } = await joinInternal();
    return started;
  }, [joinInternal]);

  const leave = useCallback(() => {
    // Invalidate any in-flight start so it cannot revive the VC after this stop.
    startSessionRef.current += 1;
    startingPromiseRef.current = null;
    setStarting(false);
    stopMeter();
    releaseAllRemoteAnalysers();
    clearPendingCalls();
    connectionsRef.current.forEach((call) => call.close());
    connectionsRef.current.clear();
    outgoingCallsRef.current.clear();
    clearAllRetries();
    answeredRef.current.clear();
    setRemoteStreams({});
    releaseAllFallbackAudio();

    rawStreamRef.current?.getTracks().forEach((t) => t.stop());
    rawStreamRef.current = null;
    try {
      sourceNodeRef.current?.disconnect();
    } catch {
      /* noop */
    }
    try {
      rnnoiseNodeRef.current?.disconnect();
    } catch {
      /* noop */
    }
    try {
      destinationRef.current?.disconnect();
    } catch {
      /* noop */
    }
    try {
      localAnalyserRef.current?.disconnect();
    } catch {
      /* noop */
    }
    try {
      masterGainRef.current?.disconnect();
    } catch {
      /* noop */
    }
    sourceNodeRef.current = null;
    destinationRef.current = null;
    rnnoiseNodeRef.current = null;
    localAnalyserRef.current = null;
    masterGainRef.current = null;
    audioCtxRef.current?.close().catch(() => undefined);
    audioCtxRef.current = null;
    localStreamRef.current = null;

    setInVc(false);
    setMuted(false);
    mutedRef.current = false;
    broadcastVcPeer(false);
  }, [
    stopMeter,
    releaseAllRemoteAnalysers,
    clearPendingCalls,
    clearAllRetries,
    broadcastVcPeer,
    releaseAllFallbackAudio,
  ]);

  const hostStart = useCallback(async () => {
    if (!isHost) return;
    setVcActive(true);
    const { started, session } = await joinInternal();
    if (!started && startSessionRef.current === session) {
      // The room must not stay LIVE when the local mic/setup failed. Skip this
      // when a newer start has superseded the failed one.
      setVcActive(false);
      broadcastVcPeer(false);
    }
  }, [isHost, setVcActive, broadcastVcPeer, joinInternal]);

  const hostStop = useCallback(() => {
    if (!isHost) return;
    leave();
    setVcActive(false);
  }, [isHost, leave, setVcActive]);

  const guestJoin = useCallback(() => {
    if (isHost) return;
    if (!roomSync.vcActive) return;
    void join();
  }, [isHost, roomSync.vcActive, join]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    rawStreamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = !next;
    });
  }, []);

  const toggleNoiseCancel = useCallback(() => {
    if (!noiseCancelAvailable) return;
    const next = !noiseCancelRef.current;
    noiseCancelRef.current = next;
    setNoiseCancel(next);
    applyNoiseCancel(next);
  }, [noiseCancelAvailable, applyNoiseCancel]);

  const setPeerVolume = useCallback((peerId: string, volume: number) => {
    const value = Math.max(0, Math.min(1, volume / 100));
    peerVolumesRef.current.set(peerId, value);
    const e = remoteAnalysersRef.current.get(peerId);
    if (e) e.gain.gain.value = value;
    const audio = fallbackAudioRef.current.get(peerId);
    if (audio) audio.volume = fallbackVolume(peerId);
  }, [fallbackVolume]);

  const setMasterVolume = useCallback((volume: number) => {
    const value = Math.max(0, Math.min(1, volume / 100));
    masterVolumeRef.current = value;
    const g = masterGainRef.current;
    if (g) g.gain.value = value;
    fallbackAudioRef.current.forEach((audio, peerId) => {
      audio.volume = Math.max(
        0,
        Math.min(1, (peerVolumesRef.current.get(peerId) ?? 1) * value)
      );
    });
  }, []);

  const getPeerVolume = useCallback((peerId: string) => {
    const e = remoteAnalysersRef.current.get(peerId);
    if (e) return Math.round(e.gain.gain.value * 100);
    const stored = peerVolumesRef.current.get(peerId);
    return stored !== undefined ? Math.round(stored * 100) : 100;
  }, []);

  const getMasterVolume = useCallback(() => {
    const g = masterGainRef.current;
    if (g) return Math.round(g.gain.value * 100);
    return Math.round(masterVolumeRef.current * 100);
  }, []);
  const handleIncomingCall = useCallback(
    (call: MediaConnection) => {
      const peerId = call.peer;
      if (peerId === myId) {
        try {
          call.close();
        } catch {
          /* noop */
        }
        return;
      }
      // Do not register calls for a VC we are not in. vcPeers may still list
      // the host after leaving, and fromHost is true before JOIN.
      if (!inVcRef.current) {
        try {
          call.close();
        } catch {
          /* noop */
        }
        return;
      }
      // Guests may receive the host's call before the host's VC_PEER arrives.
      const fromHost = !isHost && !!peer.roomId && peerId === peer.roomId;
      if (vcPeersRef.current.has(peerId) || fromHost) {
        if (audioCtxRef.current?.state === 'suspended') void audioCtxRef.current.resume().catch(() => {});
        acceptIncomingCall(call);
        return;
      }
      holdPendingCall(call);
    },
    [myId, isHost, peer.roomId, acceptIncomingCall, holdPendingCall]
  );

  useEffect(() => {
    peer.onCall(handleIncomingCall);
  }, [peer, handleIncomingCall]);

  useEffect(() => {
    const onVis = () => {
      if (!document.hidden && audioCtxRef.current?.state === 'suspended') void audioCtxRef.current.resume().catch(() => {});
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    window.addEventListener('pageshow', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onVis);
      window.removeEventListener('pageshow', onVis);
    };
  }, []);

  useEffect(() => {
    if (!audioCtxRef.current) return;
    Object.entries(remoteStreams).forEach(([peerId, stream]) => {
      if (!remoteAnalysersRef.current.has(peerId)) attachRemote(peerId, stream);
    });
  }, [remoteStreams, attachRemote]);

  useEffect(() => {
    if (inVc && localStreamRef.current) answerPending();
    promotePendingCalls();
  }, [vcPeers, inVc, answerPending, promotePendingCalls]);

  // Mesh maintenance: create outgoing calls for pairs where we are the initiator,
  // and tear down connections to peers who left the VC.
  useEffect(() => {
    // A retry only makes sense while we are in the VC and the peer remains.
    retryTimersRef.current.forEach((_timer, peerId) => {
      if (!inVc || !vcPeers.has(peerId)) {
        clearPeerRetry(peerId);
        retryAttemptsRef.current.delete(peerId);
      }
    });
    outgoingCallsRef.current.forEach((_call, peerId) => {
      if (!vcPeers.has(peerId)) outgoingCallsRef.current.delete(peerId);
    });
    if (!inVc || !myId || !localStreamRef.current) return;
    if (audioCtxRef.current?.state === 'suspended') void audioCtxRef.current.resume().catch(() => {});
    const conns = connectionsRef.current;
    vcPeers.forEach((peerId) => {
      if (peerId === myId) return;
      const isInitiator = myId > peerId;
      const existing = conns.get(peerId);
      if (isInitiator && !existing) {
        startOutgoingCall(peerId);
      }
    });
    conns.forEach((call, peerId) => {
      if (!vcPeers.has(peerId)) {
        call.close();
        conns.delete(peerId);
        answeredRef.current.delete(peerId);
        clearPeerRetry(peerId);
        retryAttemptsRef.current.delete(peerId);
        outgoingCallsRef.current.delete(peerId);
        removeRemoteStream(peerId);
      }
    });
  }, [
    inVc,
    myId,
    vcPeers,
    peer,
    startOutgoingCall,
    clearPeerRetry,
    removeRemoteStream,
    handleConnectionEnded,
  ]);

  // Auto-leave if the host closes the room.
  useEffect(() => {
    if (!roomSync.vcActive && inVc) {
      leave();
    }
  }, [roomSync.vcActive, inVc, leave]);

  // Cleanup on unmount.
  useEffect(
    () => () => {
      // Invalidate any in-flight start so a mic permission granted after the
      // component unmounts cannot create a stream/AudioContext or join the VC.
      startSessionRef.current += 1;
      startingPromiseRef.current = null;
      if (meterTimerRef.current !== undefined) {
        window.clearInterval(meterTimerRef.current);
      }
      lastPublishedLevelsRef.current = null;
      lastPublishedLocalLevelRef.current = null;
      clearPendingCalls();
      connectionsRef.current.forEach((c) => c.close());
      connectionsRef.current.clear();
      outgoingCallsRef.current.clear();
      clearAllRetries();
      releaseAllFallbackAudio();
      releaseAllRemoteAnalysers();
      rawStreamRef.current?.getTracks().forEach((t) => t.stop());
      audioCtxRef.current?.close().catch(() => undefined);
    },
    [clearPendingCalls, clearAllRetries, releaseAllFallbackAudio, releaseAllRemoteAnalysers]
  );

  return {
    inVc,
    muted,
    noiseCancel,
    noiseCancelAvailable,
    starting,
    error,
    remoteStreams,
    audioLevels,
    localLevel,
    hostStart,
    hostStop,
    guestJoin,
    leave,
    toggleMute,
    toggleNoiseCancel,
    setPeerVolume,
    setMasterVolume,
    getPeerVolume,
    getMasterVolume,
  };
}
