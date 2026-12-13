import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import {
  MAX_CHAT_NAME_LENGTH,
  SYNC_DRIFT_THRESHOLD,
  SYNC_PING_INTERVAL,
  type ChatMessage,
  type CurrentMedia,
  type LocalMediaMeta,
  type LocalPlayerEvent,
  type Participant,
  type Platform,
  type PlayerController,
  type QueueItem,
  type Role,
  type SyncMessage,
  isValidSyncMessage,
} from '../types';
import { fetchTitle } from '../titleFetcher';
import { nicoThumbnailUrl } from '../nicoThumbnail';
import {
  DriftGuard,
  effectiveDriftThreshold,
  predictRemoteTime,
  type RemoteClock,
} from '../sync/driftGuard';

/**
 * Maximum number of title requests running at once. Each request fans out to
 * several proxies, so an unbounded queue would exhaust browser connections.
 */
export const TITLE_FETCH_CONCURRENCY = 4;

export interface UseRoomSyncOptions {
  isHost: boolean;
  myId: string | null;
  connected: boolean;
  myName: string;
  broadcast: (msg: SyncMessage) => void;
  sendTo: (peerId: string, msg: SyncMessage) => void;
  /**
   * Whether the host must re-broadcast guest-originated commands. True for a
   * star transport (PeerJS) where guests only reach the host; false for a bus
   * (MQTT) where every publish already reaches every subscriber.
   * Defaults to true for backward compatibility.
   */
  relayGuestCommands?: boolean;
  /**
   * Transport-level host peer id (the room id for PeerJS/MQTT). Guest playback
   * commands are sent to this peer; when omitted the host is discovered from
   * the participant list (legacy tests/transports), and as a last resort the
   * command is broadcast as before.
   */
  hostPeerId?: string | null;
  /**
   * Optional gate for host SYNC_PING broadcasts. When it returns false (e.g.
   * the host tab is hidden and the browser paused the player locally), no
   * periodic or immediate ping is sent, so guests keep the room playing state.
   * Defaults to true.
   */
  shouldEmitSyncPing?: () => boolean;
}

export interface UseRoomSyncResult {
  controllerRef: MutableRefObject<PlayerController | null>;
  isRemoteSyncingRef: MutableRefObject<boolean>;
  participants: Participant[];
  myRole: Role;
  canControl: boolean;
  canQueue: boolean;
  driveMode: boolean;
  driveAudioOnly: boolean;
  currentMedia: CurrentMedia | null;
  queue: QueueItem[];
  currentId: string | null;
  isPlaying: boolean;
  /**
   * True once a STATE_SNAPSHOT or SYNC_PING has been applied. Before that the
   * room state is unknown, so JOIN may still use its user gesture to start
   * playback in order to satisfy the browser autoplay policy.
   */
  hasReceivedRoomState: boolean;
  /** Play as part of a user gesture without re-broadcasting a PLAY command. */
  playForGesture: () => void;
  currentTime: number;
  /**
   * 0 = automatic drift correction is running normally. 1..n = fallback hold
   * is active (automatic corrections paused to keep the video playing on a
   * device that cannot seek quickly); a manual `resyncNow()` clears it.
   */
  syncFallbackLevel: number;
  /** True while a manual resync is waiting for a playable ping to confirm/redo. */
  syncResyncing: boolean;
  /**
   * >0 when playback is continuing with a tolerated (adaptive) lag of this many
   * seconds, e.g. 8.0 on a device that needs 8s to recover from a seek. 0 when
   * sync is within the base tolerance. Lets the UI surface the trade-off and
   * offer a manual resync.
   */
  syncToleranceLag: number;
  /** Manually align to the host's latest known position and leave fallback. */
  resyncNow: () => void;
  handleIncoming: (msg: SyncMessage, fromPeerId: string) => void;
  reportLocalEvent: (e: LocalPlayerEvent) => void;
  localSeek: (seconds: number) => void;
  localLoadMedia: (
    platform: Platform,
    videoId: string,
    local?: LocalMediaMeta
  ) => void;
  titles: Record<string, string>;
  goToItem: (id: string) => void;
  goNext: () => void;
  goPrevious: () => void;
  removeFromQueue: (id: string) => void;
  moveInQueue: (fromIndex: number, toIndex: number) => void;
  delegateController: (peerId: string, role: Role) => void;
  /**
   * Rename the local participant. Returns false when the host rejects the
   * change because another participant already uses the same base name.
   */
  setMyNickname: (name: string) => boolean;
  onGuestJoined: (peerId: string, name: string) => void;
  onGuestLeft: (peerId: string) => void;
  onHostLost: () => void;
  onGuestReady: () => void;
  /**
   * Called by Player once its platform player is ready. Applies a snapshot that
   * arrived before the controller existed (e.g. immediately after JOIN).
   */
  onControllerReady: () => void;
  vcActive: boolean;
  vcPeers: Set<string>;
  setVcActive: (active: boolean) => void;
  broadcastVcPeer: (inVc: boolean) => void;
  setDriveMode: (enabled: boolean) => void;
  setDriveAudioOnly: (audioOnly: boolean) => void;
  chat: ChatMessage[];
  /** Monotonically increasing sequence of appended chat messages (trimming never decreases it). */
  chatSeq: number;
  sendChat: (text: string) => void;
}

/**
 * Aggregates all room sync state and enforces loop prevention. A single
 * `isRemoteSyncingRef` flag is raised while a remote command is applied so the
 * platform hook's change listener cannot re-broadcast the same command.
 */
function dedupeParticipants(list: Participant[]): Participant[] {
  const seen = new Set<string>();
  const out: Participant[] = [];
  for (const p of list) {
    if (seen.has(p.peerId)) continue;
    seen.add(p.peerId);
    out.push(p);
  }
  return out;
}

export function normalizeName(s: string): string {
  // NFKC folds full-width forms and composes combining characters so names
  // that look the same are treated as the same participant name. Collapsing
  // runs of whitespace keeps e.g. "Alice  Smith" and "Alice Smith" equal.
  return s
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

const HOST_NAME_SUFFIX = ' (Host)';

/**
 * The host's display name is its base name plus a reserved " (Host)" suffix.
 * Strip it before storing/using a user-supplied name so a guest cannot claim
 * the suffix and the host never gets it twice.
 */
export function stripReservedHostSuffix(name: string): string {
  let trimmed = name.trim();
  // Remove every trailing reserved suffix, not just one: a pasted
  // "Alice (Host) (Host)" must still canonicalize to "Alice".
  while (trimmed.endsWith(HOST_NAME_SUFFIX)) {
    trimmed = trimmed.slice(0, -HOST_NAME_SUFFIX.length).trimEnd();
  }
  return trimmed;
}

/**
 * The comparable display name of a participant. The host entry carries a
 * display-only " (Host)" suffix, so duplicate checks must compare its base
 * name (the name used in chat) rather than the suffixed display name.
 */
export function canonicalParticipantName(p: Participant): string {
  return normalizeName(stripReservedHostSuffix(p.name));
}

/** A fallback that is not already used by another participant. */
function uniqueGuestFallbackName(
  base: string,
  participants: Participant[],
  peerId: string,
  duplicateStyle = false
): string {
  const used = new Set(
    participants
      .filter((p) => p.peerId !== peerId)
      .map((p) => canonicalParticipantName(p))
  );
  let candidate = base.slice(0, MAX_CHAT_NAME_LENGTH);
  let suffix = 2;
  while (used.has(normalizeName(candidate))) {
    const suffixText = duplicateStyle ? ` (${suffix})` : `-${suffix}`;
    const stem = base
      .slice(0, Math.max(1, MAX_CHAT_NAME_LENGTH - suffixText.length))
      .trimEnd();
    candidate = `${stem || 'Guest'}${suffixText}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * The display name used to attribute a chat message. The host's participant
 * entry carries a display-only " (Host)" suffix that must not leak into chat.
 */
export function chatDisplayName(p: Participant): string {
  return p.isHost && p.name.endsWith(' (Host)')
    ? p.name.slice(0, -' (Host)'.length)
    : p.name;
}

export function useRoomSync(opts: UseRoomSyncOptions): UseRoomSyncResult {
  const { isHost, myId, connected, myName, broadcast, sendTo } = opts;
  const relayGuestCommands = opts.relayGuestCommands ?? true;
  const hostPeerIdOption = opts.hostPeerId ?? null;
  const shouldEmitSyncPing = opts.shouldEmitSyncPing ?? (() => true);
  // Keep the latest gate in a ref: the callback is often an inline arrow from
  // App, and the timer/callbacks must not be re-created on every render.
  const shouldEmitSyncPingRef = useRef(shouldEmitSyncPing);
  shouldEmitSyncPingRef.current = shouldEmitSyncPing;

  const controllerRef = useRef<PlayerController | null>(null);
  /**
   * The controller instance that reported it can accept commands. A controller
   * is published by Player before its player is ready, where load/seek are
   * no-ops, so a snapshot must stay pending until `onControllerReady` even
   * though `controllerRef.current` is non-null. Player replaces the controller
   * on platform switch / drive-mode teardown, so the identity must be tracked
   * instead of a one-way boolean.
   */
  const readyControllerRef = useRef<PlayerController | null>(null);
  /**
   * STATE_SNAPSHOT that could not be applied because the player controller was
   * not mounted or not ready yet. It is consumed exactly once by
   * `onControllerReady`.
   */
  const pendingSnapshotRef = useRef<{
    videoId: string;
    currentTime: number;
    isPlaying: boolean;
  } | null>(null);
  const isRemoteSyncingRef = useRef(false);
  /** Pending timer that releases the remote-sync suppression flag. */
  const remoteSyncTimerRef = useRef<number | null>(null);
  const myNameRef = useRef(myName);
  myNameRef.current = myName;

  // Low-performance guest fallback (see src/sync/driftGuard.ts).
  const driftGuardRef = useRef<DriftGuard | null>(null);
  if (!driftGuardRef.current) driftGuardRef.current = new DriftGuard();
  /** Last authoritative host timestamp, used to predict the host position. */
  const remoteClockRef = useRef<RemoteClock | null>(null);
  /**
   * Previous host ping (time + host send timestamp). A discontinuity between
   * pings means the host deliberately moved the playback position (or stalled),
   * which must be followed even while the low-performance fallback is holding
   * automatic corrections.
   */
  const lastHostPingRef = useRef<{
    time: number;
    isPlaying: boolean;
    sentAt: number | null;
    receivedAt: number;
  } | null>(null);
  /** A detected host seek that could not be followed yet (e.g. still buffering). */
  const pendingHostSeekRef = useRef(false);
  /**
   * After a manual resync, check the next playable ping against the base
   * tolerance once: the seek itself may have buffered for a while, leaving the
   * guest behind again. If that one correction fails, the normal fallback
   * takes over instead of silently accepting the residual lag.
   */
  const resyncBoostRef = useRef(false);
  /**
   * A manual resync requested while the host was rebuffering: the next
   * playable (non-buffering) SYNC_PING must align to its actual position once,
   * instead of seeking to a predicted position that the frozen host never
   * reached.
   */
  const resyncForceSeekRef = useRef(false);
  const [syncFallbackLevel, setSyncFallbackLevel] = useState(0);
  const [syncResyncing, setSyncResyncing] = useState(false);
  const [syncToleranceLag, setSyncToleranceLag] = useState(0);
  const syncFallbackTimerRef = useRef<number | null>(null);
  const resyncTimerRef = useRef<number | null>(null);

  const [participants, setParticipants] = useState<Participant[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [hasReceivedRoomState, setHasReceivedRoomState] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [vcActive, setVcActiveState] = useState(false);
  const [vcPeers, setVcPeers] = useState<Set<string>>(new Set());
  // Latest VC state for callbacks that must not capture a stale render (e.g.
  // a guest joining right after the host starts VC).
  const vcActiveRef = useRef(false);
  const vcPeersRef = useRef<Set<string>>(new Set());
  const [driveMode, setDriveModeState] = useState(false);
  const [driveAudioOnly, setDriveAudioOnlyState] = useState(false);
  const [chatState, setChatState] = useState<{ messages: ChatMessage[]; total: number }>({
    messages: [],
    total: 0,
  });
  const chat = chatState.messages;
  const chatSeq = chatState.total;

  const titleFailedRef = useRef<Set<string>>(new Set());
  const titleRetryRef = useRef<Map<string, number>>(new Map());
  /** Queue item ids that currently have a title request in flight. */
  const titleInFlightRef = useRef<Set<string>>(new Set());
  /** Per-item request token, so a stale result (removed/re-added item) is ignored. */
  const titleRequestTokenRef = useRef<Map<string, number>>(new Map());
  /** In-flight title request per queue item, so removal/unmount can abort it. */
  const titleAbortRef = useRef<Map<string, AbortController>>(new Map());
  /** Queue items waiting for a free title-request slot. */
  const titlePendingRef = useRef<QueueItem[]>([]);
  /** Pending retry timers, keyed by queue item id. */
  const titleRetryTimersRef = useRef<Map<string, number>>(new Map());
  /** False only after unmount; a ref update must not cancel in-flight results. */
  const titleMountedRef = useRef(true);
  const [titleRetryTick, setTitleRetryTick] = useState(0);
  const controllerMemoryRef = useRef<Set<string>>(new Set());
  /**
   * Roles of non-host participants before drive mode promoted them to
   * Controller. Restored when drive mode ends; peers that joined during drive
   * mode have no entry and fall back to Viewer.
   */
  const driveModeRoleBackupRef = useRef<Map<string, Role>>(new Map());

  const participantsRef = useRef<Participant[]>([]);
  const queueRef = useRef<QueueItem[]>([]);
  const currentIdRef = useRef<string | null>(null);
  const currentMediaRef = useRef<CurrentMedia | null>(null);
  const isPlayingRef = useRef(false);
  const hasReceivedRoomStateRef = useRef(false);
  const currentTimeRef = useRef(0);
  const endAdvanceRef = useRef<string | null>(null);
  const goNextRef = useRef<() => void>(() => {});
  const driveModeRef = useRef(false);
  const driveAudioOnlyRef = useRef(false);
  const chatRef = useRef<ChatMessage[]>([]);

  // The currently-playing video is derived from the queue + pointer.
  const currentMedia = useMemo<CurrentMedia | null>(() => {
    if (!currentId) return null;
    const it = queue.find((q) => q.id === currentId);
    return it
      ? { platform: it.platform, videoId: it.videoId, local: it.local }
      : null;
  }, [queue, currentId]);

  /**
   * Resolve the current media from the synchronous refs. A callback that has
   * just committed a queue/pointer change (e.g. `localLoadMedia`) must not use
   * the render-derived `currentMedia`, which still points at the old item.
   */
  const resolveCurrentMedia = useCallback((): CurrentMedia | null => {
    const id = currentIdRef.current;
    if (!id) return null;
    const it = queueRef.current.find((q) => q.id === id);
    return it
      ? { platform: it.platform, videoId: it.videoId, local: it.local }
      : null;
  }, []);

  /**
   * Keep a snapshot that has not been applied yet in step with a newer
   * authorized playback command. The snapshot is only valid for the media it
   * was recorded for, so drop it when the current media has changed.
   */
  const updatePendingSnapshot = useCallback(
    (patch: { currentTime?: number; isPlaying?: boolean }) => {
      const pending = pendingSnapshotRef.current;
      if (!pending) return;
      const media = resolveCurrentMedia();
      if (!media || media.videoId !== pending.videoId) {
        pendingSnapshotRef.current = null;
        return;
      }
      pendingSnapshotRef.current = {
        videoId: pending.videoId,
        currentTime:
          patch.currentTime === undefined
            ? pending.currentTime
            : patch.currentTime,
        isPlaying:
          patch.isPlaying === undefined ? pending.isPlaying : patch.isPlaying,
      };
    },
    [resolveCurrentMedia]
  );

  /**
   * A heartbeat may only correct the video it was sampled from. Pings without
   * an identity come from older clients and keep the legacy behaviour.
   */
  const syncPingMatchesCurrentMedia = useCallback(
    (msg: Extract<SyncMessage, { type: 'SYNC_PING' }>): boolean => {
      if (msg.platform === undefined && msg.videoId === undefined) return true;
      const media = resolveCurrentMedia();
      if (!media) return false;
      if (msg.platform !== undefined && msg.platform !== media.platform) {
        return false;
      }
      if (msg.videoId !== undefined && msg.videoId !== media.videoId) {
        return false;
      }
      return true;
    },
    [resolveCurrentMedia]
  );

  // Keep refs in sync for use inside stable callbacks.
  useEffect(() => {
    participantsRef.current = participants;
  }, [participants]);
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);
  useEffect(() => {
    currentIdRef.current = currentId;
    endAdvanceRef.current = null;
  }, [currentId]);
  useEffect(() => {
    currentMediaRef.current = currentMedia;
  }, [currentMedia]);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);
  useEffect(() => {
    currentTimeRef.current = currentTime;
  }, [currentTime]);
  useEffect(() => {
    driveModeRef.current = driveMode;
  }, [driveMode]);
  useEffect(() => {
    driveAudioOnlyRef.current = driveAudioOnly;
  }, [driveAudioOnly]);
  useEffect(() => {
    chatRef.current = chat;
  }, [chat]);

  /**
   * The myId used for the previous self-seed. A transport switch (PeerJS ->
   * MQTT) changes myId, and the old entry must be removed instead of being
   * left behind as a second self (and, on the host, as a second Host).
   */
  const prevMyIdRef = useRef<string | null>(null);

  // Seed self into the participant list once our id is known.
  useEffect(() => {
    if (!myId) return;
    const prevMyId = prevMyIdRef.current;
    prevMyIdRef.current = myId;
    const myIdChanged = prevMyId !== myId;
    setParticipants((prev) => {
      let next = dedupeParticipants(prev);
      const selfName = isHost
        ? `${stripReservedHostSuffix(myName)} (Host)`
        : myName;
      if (prevMyId && prevMyId !== myId) {
        next = next.filter((p) => p.peerId !== prevMyId);
      }
      // Only the host may drop stale Host entries: on a guest, the host in the
      // list is a remote participant whose isHost is legitimately true.
      if (isHost) {
        next = next.filter((p) => !p.isHost || p.peerId === myId);
      }
      if (next.some((p) => p.peerId === myId)) {
        // A guest's myName is only the (possibly still pending) rename
        // request. Once the self entry exists, the host's PARTICIPANTS
        // broadcast is authoritative, so a changed myName for the same id
        // must not overwrite it. The initial seed and a transport switch
        // (myId change) still use myName as before.
        if (!myIdChanged) return prev;
        return next.map((p) =>
          p.peerId === myId
            ? { ...p, name: isHost ? selfName : myName, isHost, role: isHost ? ('Host' as Role) : p.role }
            : p
        );
      }
      const self: Participant = { peerId: myId, name: isHost ? selfName : myName, isHost, role: isHost ? 'Host' : 'Viewer' };
      return dedupeParticipants([self, ...next.filter((p) => p.peerId !== myId)]);
    });
  }, [myId, isHost, myName]);

  useEffect(() => {
    titleMountedRef.current = true;
    return () => {
      titleMountedRef.current = false;
      titlePendingRef.current = [];
      for (const ctrl of titleAbortRef.current.values()) ctrl.abort();
      titleAbortRef.current.clear();
      for (const timer of titleRetryTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      titleRetryTimersRef.current.clear();
    };
  }, []);

  /**
   * Start queued title requests while there is capacity. A completed, failed
   * or aborted request calls this again so the next pending item starts
   * immediately instead of waiting for the next render.
   */
  const drainTitleQueue = useCallback(() => {
    if (!titleMountedRef.current) return;
    while (
      titleInFlightRef.current.size < TITLE_FETCH_CONCURRENCY &&
      titlePendingRef.current.length > 0
    ) {
      const item = titlePendingRef.current.shift();
      if (!item) break;
      if (titleInFlightRef.current.has(item.id)) continue;
      const retry = titleRetryRef.current.get(item.id) ?? 0;
      if (retry >= 3) {
        titleFailedRef.current.add(item.id);
        continue;
      }
      titleInFlightRef.current.add(item.id);
      const controller = new AbortController();
      titleAbortRef.current.set(item.id, controller);
      const token = (titleRequestTokenRef.current.get(item.id) ?? 0) + 1;
      titleRequestTokenRef.current.set(item.id, token);
      void (async () => {
        let title: string | null = null;
        try {
          title = await fetchTitle(item.platform, item.videoId, controller.signal);
        } catch {
          title = null;
        }
        // Results are only discarded on unmount (or when the item was removed
        // and a newer request for the same id has taken over).
        if (!titleMountedRef.current) return;
        if (titleRequestTokenRef.current.get(item.id) !== token) {
          // The removal/re-add cleanup owns the slot; keep the queue moving.
          drainTitleQueue();
          return;
        }
        titleInFlightRef.current.delete(item.id);
        titleAbortRef.current.delete(item.id);
        if (title) {
          titleRetryRef.current.delete(item.id);
          titleFailedRef.current.delete(item.id);
          const pending = titleRetryTimersRef.current.get(item.id);
          if (pending != null) {
            window.clearTimeout(pending);
            titleRetryTimersRef.current.delete(item.id);
          }
          setTitles((prev) =>
            prev[item.id] === title ? prev : { ...prev, [item.id]: title }
          );
          drainTitleQueue();
          return;
        }
        const next = retry + 1;
        titleRetryRef.current.set(item.id, next);
        if (next >= 3) {
          titleFailedRef.current.add(item.id);
          drainTitleQueue();
          return;
        }
        const pending = titleRetryTimersRef.current.get(item.id);
        if (pending != null) window.clearTimeout(pending);
        const timer = window.setTimeout(() => {
          titleRetryTimersRef.current.delete(item.id);
          if (!titleMountedRef.current) return;
          // Re-run the effect without resetting the retry count.
          setTitleRetryTick((n) => n + 1);
        }, 3000 * next);
        titleRetryTimersRef.current.set(item.id, timer);
        drainTitleQueue();
      })();
    }
  }, []);

  useEffect(() => {
    const queueIds = new Set(queue.map((q) => q.id));
    // Items that were removed while still waiting must never start a request.
    if (titlePendingRef.current.some((item) => !queueIds.has(item.id))) {
      titlePendingRef.current = titlePendingRef.current.filter((item) =>
        queueIds.has(item.id)
      );
    }
    // Forget bookkeeping for items that are no longer in the queue. Bumping
    // the request token invalidates any result that is still on its way.
    for (const id of Array.from(titleInFlightRef.current)) {
      if (queueIds.has(id)) continue;
      titleInFlightRef.current.delete(id);
      const ctrl = titleAbortRef.current.get(id);
      if (ctrl) {
        ctrl.abort();
        titleAbortRef.current.delete(id);
      }
      titleRequestTokenRef.current.set(
        id,
        (titleRequestTokenRef.current.get(id) ?? 0) + 1
      );
    }
    for (const id of Array.from(titleRetryRef.current.keys())) {
      if (!queueIds.has(id)) titleRetryRef.current.delete(id);
    }
    for (const id of Array.from(titleFailedRef.current)) {
      if (!queueIds.has(id)) titleFailedRef.current.delete(id);
    }
    for (const [id, timer] of Array.from(titleRetryTimersRef.current.entries())) {
      if (queueIds.has(id)) continue;
      window.clearTimeout(timer);
      titleRetryTimersRef.current.delete(id);
    }

    // Local items carry their display name directly; never hit the network.
    const missingLocalTitles = queue.filter(
      (q) =>
        q.platform === 'local' &&
        !!q.local &&
        titles[q.id] !== q.local.fileName
    );
    if (missingLocalTitles.length > 0) {
      setTitles((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const item of missingLocalTitles) {
          const name = item.local?.fileName;
          if (name && next[item.id] !== name) {
            next[item.id] = name;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }

    const pendingIds = new Set(titlePendingRef.current.map((item) => item.id));
    const missing = queue.filter(
      (q) =>
        q.platform !== 'local' &&
        !titles[q.id] &&
        !titleFailedRef.current.has(q.id) &&
        !titleInFlightRef.current.has(q.id) &&
        !titleRetryTimersRef.current.has(q.id) &&
        !pendingIds.has(q.id)
    );
    for (const item of missing) {
      const retry = titleRetryRef.current.get(item.id) ?? 0;
      if (retry >= 3) {
        titleFailedRef.current.add(item.id);
        continue;
      }
      titlePendingRef.current.push(item);
      pendingIds.add(item.id);
    }
    drainTitleQueue();
  }, [queue, titles, titleRetryTick, drainTitleQueue]);

  /**
   * Update the playing state and its ref together. Queue switching/removal can
   * be followed immediately by a JOIN gesture or tab-resume decision, which
   * read the ref before the next render commits.
   */
  const setPlayingState = useCallback((next: boolean) => {
    isPlayingRef.current = next;
    setIsPlaying(next);
  }, []);

  /**
   * Commit the participant list and its ref together. Transport events can
   * arrive several times in the same tick, so a handler must see the list the
   * previous handler just committed instead of waiting for the render effect.
   */
  const commitParticipants = useCallback((next: Participant[]) => {
    const deduped = dedupeParticipants(next);
    participantsRef.current = deduped;
    setParticipants(deduped);
  }, []);

  /** Commit the queue and its ref together (same-tick queue operations). */
  const commitQueue = useCallback((next: QueueItem[]) => {
    queueRef.current = next;
    setQueue(next);
  }, []);

  /** Commit the current item pointer and its ref together. */
  const commitCurrentId = useCallback((next: string | null) => {
    currentIdRef.current = next;
    endAdvanceRef.current = null;
    setCurrentId(next);
  }, []);

  /** Apply a remote command while suppressing the local change listener. */
  const applyRemote = useCallback((fn: () => void) => {
    isRemoteSyncingRef.current = true;
    try {
      fn();
    } finally {
      // Keep the suppression alive for 400ms after the *latest* remote command.
      // A previous timer must not release the flag while a newer command is
      // still being applied and before its player event has fired.
      if (remoteSyncTimerRef.current != null) {
        window.clearTimeout(remoteSyncTimerRef.current);
      }
      remoteSyncTimerRef.current = window.setTimeout(() => {
        remoteSyncTimerRef.current = null;
        isRemoteSyncingRef.current = false;
      }, 400);
    }
  }, []);

  useEffect(
    () => () => {
      if (remoteSyncTimerRef.current != null) {
        window.clearTimeout(remoteSyncTimerRef.current);
        remoteSyncTimerRef.current = null;
      }
    },
    []
  );

  const markRoomStateReceived = useCallback(() => {
    if (hasReceivedRoomStateRef.current) return;
    hasReceivedRoomStateRef.current = true;
    setHasReceivedRoomState(true);
  }, []);

  /**
   * Start playback from the JOIN click (a user gesture) without treating it as
   * a local playback command that must be broadcast. If the room state is
   * already known to be paused, keep it paused instead of starting playback.
   */
  const playForGesture = useCallback(() => {
    if (hasReceivedRoomStateRef.current && !isPlayingRef.current) {
      applyRemote(() => controllerRef.current?.pause());
      return;
    }
    applyRemote(() => controllerRef.current?.play());
  }, [applyRemote]);

  /**
   * Feed a host ping into the discontinuity detector. Returns true when the
   * host's reported position jumped *forward* beyond the expected continuation
   * of the previous ping — a deliberate seek that must be followed even while
   * the fallback is holding automatic corrections. A host stall/rebuffer makes
   * the position fall behind its continuation and is deliberately ignored.
   */
  const recordHostPing = useCallback(
    (
      msg: { currentTime: number; isPlaying: boolean; sentAt?: number },
      receivedAt: number
    ): boolean => {
      const prev = lastHostPingRef.current;
      const hasSentAt = typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt);
      lastHostPingRef.current = {
        time: msg.currentTime,
        isPlaying: msg.isPlaying,
        sentAt: hasSentAt ? (msg.sentAt as number) : null,
        receivedAt,
      };
      if (!prev) return false;
      if (prev.isPlaying !== msg.isPlaying) return false;
      const precise = hasSentAt && prev.sentAt != null;
      const elapsedSec = prev.isPlaying
        ? Math.max(
            0,
            precise
              ? ((msg.sentAt as number) - (prev.sentAt as number)) / 1000
              : (receivedAt - prev.receivedAt) / 1000
          )
        : 0;
      const delta = msg.currentTime - (prev.time + elapsedSec);
      // Only a *forward* discontinuity is a reliable seek signal. A host
      // rebuffer/stall also makes the playhead fall behind its expected
      // continuation, but that must not break the guest's fallback and pull it
      // out of the hold (a backward host seek is still handled by the normal
      // drift correction when no hold is active).
      // With send timestamps the continuation is exact; without them, network
      // jitter has to be absorbed by a much looser bound.
      const tolerance = precise ? 1.2 : 3;
      return delta > tolerance;
    },
    []
  );

  const clearResyncPending = useCallback(() => {
    setSyncResyncing(false);
    resyncForceSeekRef.current = false;
    if (resyncTimerRef.current != null) {
      window.clearTimeout(resyncTimerRef.current);
      resyncTimerRef.current = null;
    }
  }, []);

  const markResyncPending = useCallback(() => {
    setSyncResyncing(true);
    if (resyncTimerRef.current != null) window.clearTimeout(resyncTimerRef.current);
    // Do not leave a "resyncing" notice up forever if no usable ping arrives.
    resyncTimerRef.current = window.setTimeout(() => {
      resyncTimerRef.current = null;
      resyncBoostRef.current = false;
      resyncForceSeekRef.current = false;
      setSyncResyncing(false);
    }, 20000);
  }, []);

  /**
   * Mirror the drift guard's hold state into React state (badge in the UI) and
   * re-arm a timer so the badge disappears even if no further ping arrives.
   */
  const publishFallbackLevel = useCallback((at: number) => {
    const guard = driftGuardRef.current!;
    const active = guard.isHoldActive(at);
    setSyncFallbackLevel(active ? guard.activeHoldLevel : 0);
    if (syncFallbackTimerRef.current != null) {
      window.clearTimeout(syncFallbackTimerRef.current);
      syncFallbackTimerRef.current = null;
    }
    if (active) {
      syncFallbackTimerRef.current = window.setTimeout(() => {
        syncFallbackTimerRef.current = null;
        if (!driftGuardRef.current!.isHoldActive(Date.now())) {
          setSyncFallbackLevel(0);
        }
      }, Math.max(0, guard.holdEndsAt - at) + 50);
    }
  }, []);

  /** New media / new room state: forget the previous fallback history. */
  const resetDriftGuard = useCallback(
    (markSeek: boolean) => {
      const at = Date.now();
      const guard = driftGuardRef.current!;
      guard.reset();
      if (markSeek) guard.noteSeek(at);
      lastHostPingRef.current = null;
      pendingHostSeekRef.current = false;
      resyncBoostRef.current = false;
      clearResyncPending();
      setSyncToleranceLag(0);
      publishFallbackLevel(at);
    },
    [clearResyncPending, publishFallbackLevel]
  );

  useEffect(
    () => () => {
      if (resyncTimerRef.current != null) {
        window.clearTimeout(resyncTimerRef.current);
        resyncTimerRef.current = null;
      }
    },
    []
  );

  useEffect(
    () => () => {
      if (syncFallbackTimerRef.current != null) {
        window.clearTimeout(syncFallbackTimerRef.current);
        syncFallbackTimerRef.current = null;
      }
    },
    []
  );

  const canControlNow = useCallback(() => {
    if (isHost) return true;
    if (driveModeRef.current) return true;
    return (
      participantsRef.current.find((p) => p.peerId === myId)?.role ===
      'Controller'
    );
  }, [isHost, myId]);

  /** The host's peer id, from the transport or the authoritative participant list. */
  const resolveHostPeerId = useCallback((): string | null => {
    if (hostPeerIdOption) return hostPeerIdOption;
    return (
      participantsRef.current.find((p) => p.isHost && p.peerId !== myId)
        ?.peerId ?? null
    );
  }, [hostPeerIdOption, myId]);

  /**
   * Guest playback commands go to the host, which applies them and publishes
   * the authoritative state. When the host id is not known yet (legacy
   * transport / early join) fall back to the previous broadcast so the room
   * does not lose the command entirely.
   */
  const sendPlaybackCommand = useCallback(
    (msg: SyncMessage) => {
      if (isHost) {
        broadcast(msg);
        return;
      }
      const hostId = resolveHostPeerId();
      if (hostId && hostId !== myId) sendTo(hostId, msg);
      else broadcast(msg);
    },
    [broadcast, isHost, myId, resolveHostPeerId, sendTo]
  );

  /**
   * Host-side permission check (#2 model): only a Controller (or any guest in
   * drive mode) may change playback. The sender id must also match the actual
   * transport peer.
   */
  const hostAcceptsPlaybackFrom = useCallback(
    (peerId: string): boolean => {
      if (driveModeRef.current) return true;
      const participant = participantsRef.current.find(
        (p) => p.peerId === peerId
      );
      return participant?.role === 'Controller';
    },
    []
  );

  /** Guests only obey playback commands that came from the host authority. */
  const isFromHostAuthority = useCallback(
    (fromPeerId: string): boolean => {
      if (isHost) return false;
      const hostId = resolveHostPeerId();
      if (!hostId) return true;
      return fromPeerId === hostId;
    },
    [isHost, resolveHostPeerId]
  );

  /**
   * Host-only room state (#84). The host applies only messages it sent itself
   * (its transport echoes) and a guest applies only messages relayed by the
   * host. The claimed sender must also match the transport peer so a guest
   * cannot impersonate the host or another peer.
   */
  const isAuthorizedRoomStateMessage = useCallback(
    (msg: SyncMessage, fromPeerId: string): boolean => {
      if (msg.senderId !== fromPeerId) return false;
      if (isHost) return fromPeerId === myId;
      return isFromHostAuthority(fromPeerId);
    },
    [isFromHostAuthority, isHost, myId]
  );

  const canControlPlaybackNow = useCallback(() => {
    if (isHost) return true;
    if (driveModeRef.current) return true;
    return (
      participantsRef.current.find((p) => p.peerId === myId)?.role ===
      'Controller'
    );
  }, [isHost, myId]);

  /** Host time-authority ping: broadcasts current playback state to align peers. */
  const emitSyncPing = useCallback(() => {
    const controller = controllerRef.current;
    // No player yet: a fixed 0s/paused ping would make guests pause.
    if (!controller) return;
    if (!shouldEmitSyncPingRef.current()) return;
    const media = resolveCurrentMedia();
    // A player that is still loading (or was just switched) reports a
    // placeholder 0s / paused position. Broadcasting that sample would rewind
    // or pause every guest, so wait for the first real state. This applies to
    // every platform that exposes `isPositionReady`; a rebuffer after playback
    // started keeps it true and still pings (issue #76).
    if (controller.isPositionReady) {
      if (!controller.isPositionReady()) return;
    } else if (media?.platform === 'youtube') {
      if (
        controller.isBuffering?.() ||
        (controller.getCurrentTime() === 0 && !controller.getIsPlaying())
      ) {
        // Lightweight/legacy controllers do not expose `isPositionReady`.
        return;
      }
    }
    const currentTime = controller.getCurrentTime();
    const isPlaying = controller.getIsPlaying();
    // Niconico/local-file controllers freeze `getCurrentTime()` while
    // rebuffering. Still publish the playing state (issue #76), but mark the
    // sample so guests do not rewind to this stale position.
    const buffering = controller.isBuffering?.() === true;
    broadcast({
      type: 'SYNC_PING',
      currentTime,
      isPlaying,
      sentAt: Date.now(),
      ...(media ? { platform: media.platform, videoId: media.videoId } : {}),
      ...(buffering ? { buffering: true } : {}),
      senderId: myId ?? '',
    });
  }, [broadcast, myId, resolveCurrentMedia]);

  /**
   * Replay the host's current room state directly to one peer. Used both for
   * a fresh JOIN and for a guest's REQUEST_STATE after the connection is
   * restored, where no PARTICIPANTS broadcast is produced for the same peerId.
   */
  const sendRoomStateTo = useCallback(
    (peerId: string, list: Participant[] = participantsRef.current) => {
      sendTo(peerId, {
        type: 'PARTICIPANTS',
        participants: dedupeParticipants(list),
        senderId: myId ?? '',
      });
      sendTo(peerId, {
        type: 'DRIVE_MODE',
        enabled: driveModeRef.current,
        audioOnly: driveAudioOnlyRef.current,
        senderId: myId ?? '',
      });
      sendTo(peerId, {
        type: 'VC_STATE',
        active: vcActiveRef.current,
        senderId: myId ?? '',
      });
      if (vcActiveRef.current) {
        for (const id of vcPeersRef.current) {
          sendTo(peerId, {
            type: 'VC_PEER',
            peerId: id,
            inVc: true,
            senderId: myId ?? '',
          });
        }
      }
    },
    [myId, sendTo]
  );

  const handleIncoming = useCallback(
    (msg: SyncMessage, fromPeerId: string) => {
      // Transports can deliver untrusted JSON (MQTT is a public broker), so a
      // malformed message must be dropped before it mutates any room state.
      if (!isValidSyncMessage(msg)) return;
      const senderId = myId ?? '';
      // Only a chat message whose attribution the host has verified may be
      // re-broadcast by the common relay block below. The raw guest message is
      // never relayed, so a guest cannot speak in another participant's name.
      let verifiedChat: Extract<SyncMessage, { type: 'CHAT_MESSAGE' }> | null =
        null;
      // A guest-originated VC_PEER may only be relayed after the host has
      // verified that it is a self-report, and only in sanitized form.
      let verifiedVcPeer: Extract<SyncMessage, { type: 'VC_PEER' }> | null =
        null;
      // A guest-originated queue change that passed the host permission check
      // is re-broadcast in sanitized, host-authoritative form below.
      let verifiedQueueRelay: Extract<
        SyncMessage,
        { type: 'QUEUE_UPDATE' }
      > | null = null;
      // Room state is host-authoritative: a guest must not be able to rewrite
      // the participant roster, the playing media, drive mode or VC state by
      // broadcasting these messages. Only the host's own sends (host side) or
      // host-relayed sends (guest side) may apply; unauthorized messages are
      // dropped before they mutate state or get re-broadcast.
      if (
        (msg.type === 'PARTICIPANTS' ||
          msg.type === 'STATE_SNAPSHOT' ||
          msg.type === 'DRIVE_MODE' ||
          msg.type === 'VC_STATE') &&
        !isAuthorizedRoomStateMessage(msg, fromPeerId)
      ) {
        return;
      }
      // Host-authoritative guest operations: a guest never mutates other
      // guests directly. The host applies the command to its own player,
      // rejects it when the sender lacks permission, and then broadcasts the
      // resulting authoritative state to everyone (local and non-local media
      // alike, since this sync layer is shared).
      if (
        isHost &&
        fromPeerId !== myId &&
        (msg.type === 'PLAY' || msg.type === 'PAUSE' || msg.type === 'SEEK')
      ) {
        if (msg.senderId !== fromPeerId) return;
        const senderKnown = participantsRef.current.some(
          (p) => p.peerId === fromPeerId
        );
        const roomHasKnownGuests = participantsRef.current.some(
          (p) => !p.isHost && p.peerId !== myId
        );
        if (!senderKnown && roomHasKnownGuests) {
          // A peer that is not in the known room roster has no permission.
          return;
        }
        if (!senderKnown) {
          // Backward compatibility for a peer that connected before the host
          // received its participant entry: keep the legacy relay path (the
          // command is still applied on the host). Known guests always go
          // through the permission-checked authoritative path below.
          applyRemote(() => {
            const legacyController = controllerRef.current;
            if (msg.type === 'PLAY') legacyController?.play();
            else if (msg.type === 'PAUSE') legacyController?.pause();
            else legacyController?.seekTo(msg.currentTime);
          });
          if (relayGuestCommands) broadcast(msg);
          return;
        }
        if (!hostAcceptsPlaybackFrom(fromPeerId)) return;
        const controller = controllerRef.current;
        if (msg.type === 'PLAY') {
          updatePendingSnapshot({
            currentTime: msg.currentTime,
            isPlaying: true,
          });
          setPlayingState(true);
          applyRemote(() => controller?.play());
          broadcast({
            type: 'PLAY',
            currentTime: controller?.getCurrentTime() ?? msg.currentTime,
            relayedFrom: msg.senderId,
            senderId,
          });
        } else if (msg.type === 'PAUSE') {
          updatePendingSnapshot({
            currentTime: msg.currentTime,
            isPlaying: false,
          });
          setPlayingState(false);
          applyRemote(() => controller?.pause());
          broadcast({
            type: 'PAUSE',
            currentTime: controller?.getCurrentTime() ?? msg.currentTime,
            relayedFrom: msg.senderId,
            senderId,
          });
        } else {
          updatePendingSnapshot({ currentTime: msg.currentTime });
          setCurrentTime(msg.currentTime);
          applyRemote(() => controller?.seekTo(msg.currentTime));
          broadcast({
            type: 'SEEK',
            currentTime: msg.currentTime,
            relayedFrom: msg.senderId,
            senderId,
          });
        }
        return;
      }
      // Queue changes are a Controller operation too. Without the same
      // host-side check as playback, a Viewer could rewrite the queue (and the
      // current item) on the host and have it relayed to every guest. Reject
      // before the switch so the common relay block never sees it.
      if (isHost && fromPeerId !== myId && msg.type === 'QUEUE_UPDATE') {
        if (msg.senderId !== fromPeerId) return;
        const senderKnown = participantsRef.current.some(
          (p) => p.peerId === fromPeerId
        );
        const roomHasKnownGuests = participantsRef.current.some(
          (p) => !p.isHost && p.peerId !== myId
        );
        if (!senderKnown && roomHasKnownGuests) return;
        if (senderKnown && !hostAcceptsPlaybackFrom(fromPeerId)) return;
        // The host applies the command and always relays the resulting queue to
        // the other guests, even on a bus transport. Rewrite senderId to the
        // host so guests accept it as host-authoritative, and keep the
        // originating peer so that peer can skip its own relayed echo.
        verifiedQueueRelay = {
          ...msg,
          senderId,
          relayedFrom: msg.senderId,
        };
      }
      // A guest must ignore a peer-to-peer QUEUE_UPDATE that did not come from
      // the host: on a bus every guest sees every publish, so a Viewer could
      // otherwise rewrite everyone's queue while bypassing the host check.
      if (
        !isHost &&
        msg.type === 'QUEUE_UPDATE' &&
        !isFromHostAuthority(fromPeerId)
      ) {
        return;
      }
      // A guest must ignore a peer-to-peer PLAY/PAUSE/SEEK that did not come
      // from the host (old clients still broadcast directly).
      if (
        !isHost &&
        (msg.type === 'PLAY' || msg.type === 'PAUSE' || msg.type === 'SEEK') &&
        msg.senderId !== myId &&
        !isFromHostAuthority(fromPeerId)
      ) {
        return;
      }
      switch (msg.type) {
        case 'PLAY': {
          // The host relays a guest's command back to every peer. The guest
          // already applied its own PLAY locally, so its relayed echo must not
          // issue a second play command.
          if (msg.relayedFrom === myId) break;
          // A newer authorized command must also update a snapshot that is
          // still waiting for the controller, or ready would apply stale state.
          updatePendingSnapshot({
            currentTime: msg.currentTime,
            isPlaying: true,
          });
          // A resume that follows a pause may carry a deliberate host seek
          // (the host paused, dragged the bar, then pressed play). Detect it
          // from the paused state before it is overwritten below.
          const wasPaused = !isPlayingRef.current;
          setPlayingState(true);
          if (!isHost && msg.senderId !== myId) {
            remoteClockRef.current = {
              time: msg.currentTime,
              isPlaying: true,
              at: Date.now(),
            };
          }
          // Re-baseline the discontinuity detector, but keep any already
          // detected host seek: it must still be followed after the resume.
          lastHostPingRef.current = null;
          const controller = controllerRef.current;
          if (
            !isHost &&
            msg.senderId !== myId &&
            wasPaused &&
            controller &&
            !driveModeRef.current &&
            Math.abs(controller.getCurrentTime() - msg.currentTime) >
              SYNC_DRIFT_THRESHOLD
          ) {
            // Treat the jump as an explicit host seek instead of waiting for
            // the next SYNC_PING (which a fallback hold could delay for a long
            // time). Clear the hold and start from the host's position.
            const resumeAt = Date.now();
            driftGuardRef.current!.clearHold();
            driftGuardRef.current!.noteSeek(resumeAt);
            pendingHostSeekRef.current = false;
            resyncBoostRef.current = false;
            clearResyncPending();
            setSyncToleranceLag(0);
            publishFallbackLevel(resumeAt);
            setCurrentTime(msg.currentTime);
            applyRemote(() => {
              controller.seekTo(msg.currentTime);
              controller.play();
            });
          } else {
            applyRemote(() => controllerRef.current?.play());
          }
          break;
        }
        case 'PAUSE': {
          // See PLAY: ignore the host-relayed echo of this guest's own pause.
          if (msg.relayedFrom === myId) break;
          updatePendingSnapshot({
            currentTime: msg.currentTime,
            isPlaying: false,
          });
          setPlayingState(false);
          if (!isHost && msg.senderId !== myId) {
            remoteClockRef.current = {
              time: msg.currentTime,
              isPlaying: false,
              at: Date.now(),
            };
          }
          // Nothing to chase while paused; release the current hold so the
          // badge does not linger, but keep the escalation history so a device
          // that keeps failing still backs off after the pause.
          const pauseAt = Date.now();
          driftGuardRef.current!.releaseHold();
          lastHostPingRef.current = null;
          resyncBoostRef.current = false;
          clearResyncPending();
          setSyncToleranceLag(0);
          publishFallbackLevel(pauseAt);
          applyRemote(() => controllerRef.current?.pause());
          break;
        }
        case 'SEEK': {
          // The PeerJS star relay sends a guest's command back to the sender.
          // The guest already seeked locally in localSeek(), so applying its
          // own relayed SEEK would seek (and buffer) a second time. The host
          // rewrites senderId to itself, so relayedFrom identifies the origin.
          if (msg.senderId === myId || msg.relayedFrom === myId) break;
          if (driveModeRef.current && !isHost) break;
          // A seek only moves the position; keep the pending playback state.
          updatePendingSnapshot({ currentTime: msg.currentTime });
          const seekAt = Date.now();
          if (!isHost && msg.senderId !== myId) {
            remoteClockRef.current = {
              time: msg.currentTime,
              isPlaying: remoteClockRef.current?.isPlaying ?? true,
              at: seekAt,
            };
          }
          // An explicit seek is a fresh position: leave fallback and give the
          // player a settle window before any automatic correction is allowed.
          driftGuardRef.current!.clearHold();
          driftGuardRef.current!.noteSeek(seekAt);
          lastHostPingRef.current = null;
          pendingHostSeekRef.current = false;
          resyncBoostRef.current = false;
          clearResyncPending();
          setSyncToleranceLag(0);
          publishFallbackLevel(seekAt);
          setCurrentTime(msg.currentTime);
          applyRemote(() => controllerRef.current?.seekTo(msg.currentTime));
          break;
        }
        case 'SYNC_PING': {
          // SYNC_PING is the host's time authority message. Validate the
          // sender before touching any clock/playing state so a rejected ping
          // cannot poison refs or drive a drift correction. On the host only
          // its own echo is acceptable (Controllers and drive-mode guests
          // included: nobody but the host owns time). On a guest, only the
          // resolved host may apply, and the claimed sender must match the
          // transport peer. Until the host id resolves, require at least that
          // match so a peer cannot impersonate another peer.
          if (isHost) {
            if (fromPeerId !== myId) return;
          } else {
            if (msg.senderId === myId) return;
            if (msg.senderId !== fromPeerId) return;
            if (!isFromHostAuthority(fromPeerId)) return;
          }
          // A delayed heartbeat from the previously loaded video must not
          // seek/pause the new one. Legacy pings without identity still apply.
          if (!syncPingMatchesCurrentMedia(msg)) return;
          markRoomStateReceived();
          isPlayingRef.current = msg.isPlaying;
          if (driveModeRef.current && !isHost) break;
          if (!isHost && msg.buffering === true) {
            // The host is rebuffering and its position is frozen: keep the
            // playing state in sync but do not chase the stale position. The
            // clock must still record the frozen position and flag itself so
            // `predictRemoteTime` does not extrapolate past it.
            setPlayingState(msg.isPlaying);
            remoteClockRef.current = {
              time: msg.currentTime,
              isPlaying: msg.isPlaying,
              at: Date.now(),
              buffering: true,
            };
            break;
          }
          const pingAt = Date.now();
          if (!isHost && msg.senderId !== myId) {
            // A host position jump (user seek) must be followed even while the
            // low-performance fallback is holding automatic corrections. Do not
            // confuse it with the lag this device accumulates while buffering.
            if (recordHostPing(msg, pingAt)) pendingHostSeekRef.current = true;
            remoteClockRef.current = {
              time: msg.currentTime,
              isPlaying: msg.isPlaying,
              at: pingAt,
              buffering: false,
            };
          }
          if (!currentMediaRef.current) break;
          const controller = controllerRef.current;
          if (!controller) break;
          const local = controller.getCurrentTime();
          const drift = Math.abs(local - msg.currentTime);
          const hostSeekPending = pendingHostSeekRef.current;
          const resyncBoost = resyncBoostRef.current;
          // A resync requested during a host rebuffer is applied to the first
          // playable ping, even when the drift is inside the normal tolerance:
          // the user explicitly asked to align with the host's actual position.
          const forceResync = resyncForceSeekRef.current;
          if (forceResync) resyncForceSeekRef.current = false;
          if (hostSeekPending) {
            // The host deliberately moved: the fallback's "do not chase" rule
            // no longer applies, and the normal (not adaptive) tolerance is
            // used so the change is actually followed.
            driftGuardRef.current!.clearHold();
          }
          // A device that needs e.g. 6s to recover from a seek can never hold
          // the default 1.5s bound; tolerate the lag its own buffering causes
          // (capped by DRIFT_ADAPTIVE_MAX_SEC) instead of re-seeking forever.
          // A host seek or an explicit user resync is checked against the base
          // tolerance instead, so it is not silently absorbed.
          const threshold =
            hostSeekPending || resyncBoost || forceResync || !msg.isPlaying
              ? SYNC_DRIFT_THRESHOLD
              : effectiveDriftThreshold(controller.getSeekRecoveryMs?.() ?? 0);
          const buffering = controller.isBuffering?.() ?? false;
          const decision = driftGuardRef.current!.evaluate({
            drift,
            isBuffering: buffering,
            threshold,
            at: pingAt,
          });
          if (decision.action === 'correct' || forceResync) {
            // A correction is starting; the tolerated-lag notice is transient.
            setSyncToleranceLag(0);
            setCurrentTime(msg.currentTime);
            setPlayingState(msg.isPlaying);
            applyRemote(() => {
              controller.seekTo(msg.currentTime);
              if (msg.isPlaying) controller.play();
              else controller.pause();
            });
            if (hostSeekPending) {
              // Following a host seek is not a failed automatic correction:
              // start a settle window, do not add a fallback strike.
              driftGuardRef.current!.noteSeek(pingAt);
              pendingHostSeekRef.current = false;
            } else if (forceResync) {
              // A deferred manual resync is a fresh seek, not a failed
              // automatic correction.
              driftGuardRef.current!.noteSeek(pingAt);
            } else {
              driftGuardRef.current!.noteCorrection(pingAt);
            }
            if (resyncBoost || forceResync) {
              resyncBoostRef.current = false;
              clearResyncPending();
            }
            publishFallbackLevel(pingAt);
          } else {
            if (hostSeekPending && decision.reason === 'within-threshold') {
              pendingHostSeekRef.current = false;
            }
            if (resyncBoost && decision.reason === 'within-threshold') {
              resyncBoostRef.current = false;
              clearResyncPending();
            }
            if (decision.reason === 'within-threshold' && !buffering) {
              // Distinguish "aligned" from "playing at a tolerated lag": the
              // latter must be visible (and resyncable) instead of silently
              // accepted.
              const lag = drift > SYNC_DRIFT_THRESHOLD + 0.5 ? Math.round(drift * 10) / 10 : 0;
              setSyncToleranceLag(lag);
            } else if (decision.reason === 'fallback-hold') {
              setSyncToleranceLag(0);
            }
            setPlayingState(msg.isPlaying);
            publishFallbackLevel(pingAt);
          }
          break;
        }
        case 'PARTICIPANTS': {
          commitParticipants(msg.participants);
          break;
        }
        case 'REQUEST_STATE': {
          if (!isHost) break;
          // Only the transport peer that actually sent the request may ask for
          // its own state. Without this check any connected peer could claim
          // another (or a nonexistent) senderId and make the host queue state
          // messages for it. The requester must also be a current participant:
          // a peer that has left or has not joined yet must not receive state.
          if (msg.senderId !== fromPeerId) break;
          if (
            !participantsRef.current.some((p) => p.peerId === fromPeerId)
          ) {
            break;
          }
          // A reconnecting guest keeps the same peerId, so onGuestJoined's
          // dedupe skips it and no PARTICIPANTS broadcast reaches it. Replay
          // the room state directly so the guest recovers the full list, VC
          // and drive mode without waiting for the next membership change.
          sendRoomStateTo(fromPeerId);
          if (currentMediaRef.current) {
            sendTo(fromPeerId, {
              type: 'STATE_SNAPSHOT',
              platform: currentMediaRef.current.platform,
              videoId: currentMediaRef.current.videoId,
              currentTime: controllerRef.current?.getCurrentTime() ?? 0,
              isPlaying: controllerRef.current?.getIsPlaying() ?? false,
              queue: queueRef.current,
              currentId: currentIdRef.current,
              senderId,
            });
          } else {
            // A guest that reconnects without unmounting keeps its previous
            // queue/currentId. The host may have removed the last item while it
            // was away, so always overwrite that stale state, even with an
            // empty queue and a null currentId.
            sendTo(fromPeerId, {
              type: 'QUEUE_UPDATE',
              queue: queueRef.current,
              currentId: currentIdRef.current,
              currentTime: 0,
              senderId,
            });
          }
          break;
        }
        case 'QUEUE_UPDATE': {
          commitQueue(msg.queue);
          const changed = msg.currentId !== currentIdRef.current;
          const restart = msg.restart === true;
          commitCurrentId(msg.currentId);
          if (changed || restart) {
            const it = msg.queue.find((q) => q.id === msg.currentId);
            if (it) {
              // Keep a snapshot that arrives while the player is still mounting
              // in step with the new item, so it cannot apply the previous
              // video's position once a controller becomes available.
              pendingSnapshotRef.current = {
                videoId: it.videoId,
                currentTime: msg.currentTime,
                isPlaying: true,
              };
              // The new item is playing for the room. Drive-mode guests do not
              // operate their player, but their state must still reflect it.
              setPlayingState(true);
              if (!(driveModeRef.current && !isHost)) {
                if (!isHost) {
                  remoteClockRef.current = {
                    time: msg.currentTime,
                    isPlaying: remoteClockRef.current?.isPlaying ?? true,
                    at: Date.now(),
                  };
                }
                // New media: forget the old item's fallback history and keep
                // automatic corrections away while it loads.
                resetDriftGuard(true);
                // A restart we sent ourselves comes back via the host relay;
                // the local player was already restarted in goToItem, so
                // applying it again would reload it twice. The host rewrites
                // senderId to its own id, so the original sender is carried in
                // relayedFrom.
                if (
                  !(
                    restart &&
                    (msg.senderId === myId || msg.relayedFrom === myId)
                  )
                ) {
                  applyRemote(() => {
                    controllerRef.current?.loadMedia(it.videoId);
                    controllerRef.current?.seekTo(msg.currentTime);
                    controllerRef.current?.play();
                  });
                }
              }
            } else {
              pendingSnapshotRef.current = null;
              setPlayingState(false);
              // The room has no current item (e.g. the host removed the last
              // one), so a guest must stop its local player too. SYNC_PING
              // cannot do it afterwards: currentMediaRef is null by then.
              // Drive-mode guests leave player operation to the host.
              if (!(driveModeRef.current && !isHost)) {
                applyRemote(() => controllerRef.current?.pause());
              }
            }
          }
          break;
        }
        case 'STATE_SNAPSHOT': {
          markRoomStateReceived();
          commitQueue(msg.queue);
          commitCurrentId(msg.currentId);
          setCurrentTime(msg.currentTime);
          setPlayingState(msg.isPlaying);
          if (driveModeRef.current && !isHost) break;
          if (!isHost) {
            remoteClockRef.current = {
              time: msg.currentTime,
              isPlaying: msg.isPlaying,
              at: Date.now(),
            };
          }
          resetDriftGuard(true);
          const controller = controllerRef.current;
          if (
            !controller ||
            (controller !== readyControllerRef.current &&
              controller.isPositionReady?.() === false)
          ) {
            // Player mounts only after `currentMedia` is set, so the first
            // snapshot after JOIN arrives before a controller exists. A
            // controller may also be published before its player is ready, in
            // which case load/seek are no-ops. Keep the latest position/state
            // and replay it once the player reports ready; otherwise the guest
            // would start at 0 until the next SYNC_PING. Controllers without
            // `isPositionReady` (lightweight/legacy) apply immediately as
            // before.
            pendingSnapshotRef.current = {
              videoId: msg.videoId,
              currentTime: msg.currentTime,
              isPlaying: msg.isPlaying,
            };
            break;
          }
          pendingSnapshotRef.current = null;
          applyRemote(() => {
            controller.loadMedia(msg.videoId);
            controller.seekTo(msg.currentTime);
            // Some platforms (YouTube loadVideoById, Niconico loadComplete)
            // start playback as part of loading. When the host is paused, stop
            // it explicitly so joining/reconnecting guests stay paused.
            if (msg.isPlaying) controller.play();
            else controller.pause();
          });
          break;
        }
        case 'DRIVE_MODE': {
          // Update the ref synchronously: DRIVE_MODE(true) and (false) can
          // arrive in the same tick, before React commits the state effect.
          const wasDriveMode = driveModeRef.current;
          driveModeRef.current = msg.enabled;
          setDriveModeState(msg.enabled);
          setDriveAudioOnlyState(msg.audioOnly);
          // The video player is hidden/torn down for drive-mode guests, so a
          // pending fallback state must not survive the mode switch.
          if (!isHost) {
            resetDriftGuard(false);
            if (wasDriveMode && !msg.enabled) {
              // A QUEUE_UPDATE received while driving only recorded a pending
              // snapshot. That position is stale by the time the player mounts
              // again, so drop it and ask the host for the current state.
              pendingSnapshotRef.current = null;
              broadcast({ type: 'REQUEST_STATE', senderId });
            }
          }
          break;
        }
        case 'ROLE_UPDATE':
          break;
        case 'NAME_UPDATE': {
          if (!isHost) break;
          // Only the sender may rename itself. Without this check any peer
          // could rename another participant by putting a different peerId in
          // the message.
          if (msg.peerId !== fromPeerId) break;
          const nextName = msg.name.trim();
          // An empty nickname is not a valid rename: ignore it entirely so the
          // participant name, Controller memory and broadcast stay untouched
          // (also covers old clients and direct messages).
          if (!nextName) break;
          // The " (Host)" suffix belongs to the host display entry only. Ignore
          // a guest's attempt to rename itself to e.g. "Alice (Host)".
          if (nextName.endsWith(HOST_NAME_SUFFIX)) break;
          const nextNorm = normalizeName(nextName);
          // Reject a name already used by another participant. Renaming would
          // otherwise duplicate the display name and overwrite/drop the other
          // participant's Controller memory.
          if (
            participantsRef.current.some(
              (p) =>
                p.peerId !== msg.peerId &&
                canonicalParticipantName(p) === nextNorm
            )
          ) {
            break;
          }
          const oldParticipant = participantsRef.current.find(
            (p) => p.peerId === msg.peerId
          );
          const updated = dedupeParticipants(
            participantsRef.current.map((p) =>
              p.peerId === msg.peerId ? { ...p, name: nextName } : p
            )
          );
          const updatedParticipant = updated.find(
            (p) => p.peerId === msg.peerId
          );
          if (oldParticipant && updatedParticipant) {
            const oldNorm = normalizeName(oldParticipant.name);
            const newNorm = normalizeName(updatedParticipant.name);
            // Move the Controller memory to the new name so a reconnect under
            // the new nickname restores the role, while the old nickname can no
            // longer inherit it.
            if (oldNorm !== newNorm) {
              controllerMemoryRef.current.delete(oldNorm);
              if (updatedParticipant.role === 'Controller') {
                controllerMemoryRef.current.add(newNorm);
              } else {
                controllerMemoryRef.current.delete(newNorm);
              }
            }
          }
          commitParticipants(updated);
          broadcast({ type: 'PARTICIPANTS', participants: updated, senderId });
          break;
        }
        case 'VC_STATE': {
          vcActiveRef.current = msg.active;
          setVcActiveState(msg.active);
          break;
        }
        case 'VC_PEER': {
          // The claimed sender must match the transport peer. Otherwise a
          // guest could add an arbitrary peer id to the voice-call mesh.
          if (msg.senderId !== fromPeerId) break;
          const selfReport = msg.peerId === msg.senderId;
          const peerIsParticipant = participantsRef.current.some(
            (p) => p.peerId === msg.peerId
          );
          if (isHost) {
            if (fromPeerId !== myId) {
              // A guest may only announce itself, and only a current
              // participant. Departures are handled locally by the host; a
              // guest must not remove an arbitrary peer from the call.
              if (!selfReport) break;
              if (msg.inVc && !peerIsParticipant) break;
            }
          } else if (isFromHostAuthority(fromPeerId)) {
            // Host-relayed state is authoritative for any target. A true entry
            // still has to refer to someone on the roster; a false entry may
            // clean up a peer that has already left it.
            if (msg.inVc && !peerIsParticipant) break;
          } else {
            // Other guests may only report their own membership.
            if (!selfReport) break;
            if (msg.inVc && !peerIsParticipant) break;
          }
          const next = new Set(vcPeersRef.current);
          if (msg.inVc) next.add(msg.peerId);
          else next.delete(msg.peerId);
          vcPeersRef.current = next;
          setVcPeers(next);
          if (isHost && fromPeerId !== myId) {
            verifiedVcPeer = {
              type: 'VC_PEER',
              peerId: msg.peerId,
              inVc: msg.inVc,
              senderId,
            };
          }
          break;
        }
        case 'CHAT_MESSAGE': {
          // senderId === peerId on this variant: skip echoes of own messages.
          if (msg.senderId === myId) break;
          let chatMessage = msg;
          if (isHost && fromPeerId !== myId) {
            // A guest may only speak for itself, and only when the host can
            // attribute it to a participant it has actually admitted. Drop
            // forged or unattributable chat before it is added or relayed.
            if (msg.senderId !== fromPeerId || msg.peerId !== fromPeerId) break;
            const participant = participantsRef.current.find(
              (p) => p.peerId === fromPeerId
            );
            if (!participant) break;
            chatMessage = { ...msg, name: chatDisplayName(participant) };
            verifiedChat = chatMessage;
          } else if (!isHost) {
            // The host-relayed form of a guest chat uses the same peer id for
            // both fields; anything else is a forged attribution.
            if (msg.senderId !== msg.peerId) break;
            const participant = participantsRef.current.find(
              (p) => p.peerId === msg.peerId
            );
            chatMessage = {
              ...msg,
              name: participant ? chatDisplayName(participant) : msg.name,
            };
          }
          const id = `${chatMessage.peerId}-${chatMessage.timestamp}`;
          setChatState((prev) => {
            if (prev.messages.some((m) => m.id === id)) return prev;
            const next = [
              ...prev.messages,
              {
                id,
                peerId: chatMessage.peerId,
                name: chatMessage.name,
                text: chatMessage.text,
                timestamp: chatMessage.timestamp,
              },
            ];
            return {
              messages: next.length > 200 ? next.slice(next.length - 200) : next,
              total: prev.total + 1,
            };
          });
          break;
        }
      }

      // A permitted guest queue change is always relayed: on a star transport
      // the other guests need it, and on a bus the original publish was
      // attributed to the guest, which guests now reject as non-host. The host
      // form carries the host's senderId and the original sender in
      // relayedFrom.
      if (verifiedQueueRelay) {
        broadcast(verifiedQueueRelay);
      }
      // Star topology: host rebroadcasts a guest's playback command to other guests.
      // On a bus transport the broker already delivered it to every subscriber.
      if (
        relayGuestCommands &&
        isHost &&
        fromPeerId !== myId &&
        (msg.type === 'PLAY' || msg.type === 'PAUSE' || msg.type === 'SEEK')
      ) {
        broadcast(msg);
      }
      if (
        relayGuestCommands &&
        isHost &&
        fromPeerId !== myId &&
        msg.type === 'VC_PEER' &&
        verifiedVcPeer
      ) {
        broadcast(verifiedVcPeer);
      }
      if (
        relayGuestCommands &&
        isHost &&
        fromPeerId !== myId &&
        msg.type === 'CHAT_MESSAGE' &&
        verifiedChat
      ) {
        broadcast(verifiedChat);
      }
    },
    [applyRemote, broadcast, clearResyncPending, commitCurrentId, commitParticipants, commitQueue, hostAcceptsPlaybackFrom, isAuthorizedRoomStateMessage, isFromHostAuthority, isHost, markRoomStateReceived, myId, publishFallbackLevel, recordHostPing, relayGuestCommands, resetDriftGuard, sendRoomStateTo, sendTo, setPlayingState, updatePendingSnapshot]
  );

  const reportLocalEvent = useCallback(
    (e: LocalPlayerEvent) => {
      // Viewers must not broadcast playback changes. `END` still runs below so
      // the local UI stays consistent; `goNext` keeps its own permission guard.
      if (
        (e.kind === 'PLAY' || e.kind === 'PAUSE' || e.kind === 'SEEK') &&
        !canControlPlaybackNow()
      ) {
        return;
      }
      if (driveModeRef.current && !isHost && e.kind !== 'PLAY' && e.kind !== 'PAUSE') return;
      const senderId = myId ?? '';
      if (e.kind === 'PLAY') {
        setPlayingState(true);
        sendPlaybackCommand({ type: 'PLAY', currentTime: e.currentTime, senderId });
      } else if (e.kind === 'PAUSE') {
        setPlayingState(false);
        // A local pause leaves nothing to chase; do not keep the fallback
        // notice up while the room is paused.
        const pauseAt = Date.now();
        driftGuardRef.current!.clearHold();
        resyncBoostRef.current = false;
        clearResyncPending();
        setSyncToleranceLag(0);
        publishFallbackLevel(pauseAt);
        sendPlaybackCommand({ type: 'PAUSE', currentTime: e.currentTime, senderId });
      } else if (e.kind === 'SEEK') {
        // The local player already seeked itself; only update the room position
        // and notify peers. Calling controller.seekTo here would seek twice.
        const seekAt = Date.now();
        setCurrentTime(e.currentTime);
        driftGuardRef.current!.clearHold();
        driftGuardRef.current!.noteSeek(seekAt);
        publishFallbackLevel(seekAt);
        sendPlaybackCommand({ type: 'SEEK', currentTime: e.currentTime, senderId });
      } else if (e.kind === 'END') {
        setPlayingState(false);
        const cur = currentIdRef.current;
        if (cur && endAdvanceRef.current !== cur) {
          endAdvanceRef.current = cur;
          goNextRef.current();
        }
      }
    },
    [canControlPlaybackNow, isHost, myId, publishFallbackLevel, sendPlaybackCommand, setPlayingState]
  );

  const localSeek = useCallback(
    (seconds: number) => {
      if (!canControlPlaybackNow()) return;
      const at = Date.now();
      // An explicit seek is a fresh position: leave fallback and give the
      // player a settle window before automatic corrections resume.
      driftGuardRef.current!.clearHold();
      driftGuardRef.current!.noteSeek(at);
      publishFallbackLevel(at);
      setCurrentTime(seconds);
      applyRemote(() => controllerRef.current?.seekTo(seconds));
      sendPlaybackCommand({ type: 'SEEK', currentTime: seconds, senderId: myId ?? '' });
    },
    [applyRemote, canControlPlaybackNow, myId, publishFallbackLevel, sendPlaybackCommand]
  );

  /**
   * The self name that the room has confirmed. A guest's participant entry is
   * authoritative (the host may still reject a pending rename); the nickname
   * input value must not be used for chat or media attribution.
   */
  const getConfirmedSelfName = useCallback((): string => {
    const self = participantsRef.current.find((p) => p.peerId === myId);
    if (!self) return myNameRef.current;
    if (!isHost) return self.name;
    // The host's list entry carries a display-only "(Host)" suffix.
    return self.name.endsWith(' (Host)')
      ? self.name.slice(0, -' (Host)'.length)
      : self.name;
  }, [isHost, myId]);

  const localLoadMedia = useCallback(
    (platform: Platform, videoId: string, local?: LocalMediaMeta) => {
      if (!canControlNow()) return;
      const id = `${platform}:${videoId}`;
      const exists = queueRef.current.some((q) => q.id === id);
      const nextQueue = exists
        ? queueRef.current
        : [
            ...queueRef.current,
            {
              id,
              platform,
              videoId,
              addedBy: getConfirmedSelfName(),
              ...(local ? { local } : {}),
            },
          ];
      const wasEmpty = currentIdRef.current === null;
      const wasAtTailAndStopped =
        !wasEmpty &&
        !exists &&
        (() => {
          const cur = currentIdRef.current;
          if (!cur) return false;
          const idx = queueRef.current.findIndex((q) => q.id === cur);
          return idx === queueRef.current.length - 1 && !isPlayingRef.current;
        })();
      commitQueue(nextQueue);
      if (wasEmpty || wasAtTailAndStopped) {
        commitCurrentId(id);
        if (!driveModeRef.current || isHost) {
          // A local player mounts only after this state update, so the
          // load/seek/play below cannot reach it yet. Queue the position for
          // `onControllerReady` once the file metadata is available.
          if (platform === 'local') {
            pendingSnapshotRef.current = {
              videoId,
              currentTime: 0,
              isPlaying: true,
            };
          }
          resetDriftGuard(true);
          applyRemote(() => {
            controllerRef.current?.loadMedia(videoId);
            controllerRef.current?.seekTo(0);
            controllerRef.current?.play();
          });
          setPlayingState(true);
        }
        broadcast({
          type: 'QUEUE_UPDATE',
          queue: nextQueue,
          currentId: id,
          currentTime: 0,
          senderId: myId ?? '',
        });
        if (isHost) emitSyncPing();
        return;
      }
      broadcast({
        type: 'QUEUE_UPDATE',
        queue: nextQueue,
        currentId: currentIdRef.current,
        currentTime: controllerRef.current?.getCurrentTime() ?? 0,
        senderId: myId ?? '',
      });
      if (isHost) emitSyncPing();
    },
    [applyRemote, broadcast, canControlNow, commitCurrentId, commitQueue, emitSyncPing, getConfirmedSelfName, isHost, myId, resetDriftGuard, setPlayingState]
  );

  const goToItem = useCallback(
    (id: string) => {
      if (!canControlNow()) return;
      const it = queueRef.current.find((q) => q.id === id);
      if (!it) return;
      const restart = id === currentIdRef.current;
      commitCurrentId(id);
      resetDriftGuard(true);
      if (!driveModeRef.current || isHost) {
        if (it.platform === 'local' && !restart) {
          // The local player mounts/loads from this state update; apply the
          // start position when its first `loadedmetadata` arrives.
          pendingSnapshotRef.current = {
            videoId: it.videoId,
            currentTime: 0,
            isPlaying: true,
          };
        }
        applyRemote(() => {
          controllerRef.current?.loadMedia(it.videoId);
          // `getCurrentTime()` may still report the previous video right after
          // loadMedia(), so restart explicitly instead of broadcasting it.
          controllerRef.current?.seekTo(0);
          controllerRef.current?.play();
        });
        setCurrentTime(0);
      }
      // The room is playing the new item. Reflect that even for drive-mode
      // guests, which leave the actual player operation to the host.
      setPlayingState(true);
      broadcast({
        type: 'QUEUE_UPDATE',
        queue: queueRef.current,
        currentId: id,
        currentTime: 0,
        ...(restart ? { restart: true } : {}),
        senderId: myId ?? '',
      });
      if (isHost) emitSyncPing();
    },
    [applyRemote, broadcast, canControlNow, commitCurrentId, emitSyncPing, isHost, myId, resetDriftGuard, setPlayingState]
  );

  const goNext = useCallback(() => {
    if (!canControlNow()) return;
    const cur = currentIdRef.current;
    if (!cur) return;
    const idx = queueRef.current.findIndex((q) => q.id === cur);
    if (idx < 0 || idx >= queueRef.current.length - 1) return;
    goToItem(queueRef.current[idx + 1].id);
  }, [canControlNow, goToItem]);
  goNextRef.current = goNext;

  const goPrevious = useCallback(() => {
    if (!canControlNow()) return;
    const cur = currentIdRef.current;
    if (!cur) return;
    const idx = queueRef.current.findIndex((q) => q.id === cur);
    if (idx <= 0) return;
    goToItem(queueRef.current[idx - 1].id);
  }, [canControlNow, goToItem]);

  const removeFromQueue = useCallback(
    (id: string) => {
      if (!canControlNow()) return;
      const idx = queueRef.current.findIndex((q) => q.id === id);
      if (idx < 0) return;
      const nextQueue = queueRef.current.filter((q) => q.id !== id);
      let nextCurrentId = currentIdRef.current;
      let nextCurrentTime = controllerRef.current?.getCurrentTime() ?? 0;
      if (currentIdRef.current === id) {
        const replacement = nextQueue[idx] ?? nextQueue[idx - 1] ?? null;
        nextCurrentId = replacement ? replacement.id : null;
        resetDriftGuard(!!replacement);
        if (replacement) {
          // The replacement is playing for the room, including when this client
          // is a drive-mode guest that does not operate its own player.
          setPlayingState(true);
          if (!driveModeRef.current || isHost) {
            if (replacement.platform === 'local') {
              // Apply the start position once the local player is ready.
              pendingSnapshotRef.current = {
                videoId: replacement.videoId,
                currentTime: 0,
                isPlaying: true,
              };
            }
            applyRemote(() => {
              controllerRef.current?.loadMedia(replacement.videoId);
              // The old playhead can still be reported right after
              // loadMedia(); the replacement must start from the beginning.
              controllerRef.current?.seekTo(0);
              controllerRef.current?.play();
            });
            setCurrentTime(0);
            nextCurrentTime = 0;
          }
        } else {
          setPlayingState(false);
          if (!driveModeRef.current || isHost) {
            applyRemote(() => controllerRef.current?.pause());
          }
        }
      }
      commitQueue(nextQueue);
      commitCurrentId(nextCurrentId);
      broadcast({
        type: 'QUEUE_UPDATE',
        queue: nextQueue,
        currentId: nextCurrentId,
        currentTime: nextCurrentTime,
        senderId: myId ?? '',
      });
      if (isHost) emitSyncPing();
    },
    [applyRemote, broadcast, canControlNow, commitCurrentId, commitQueue, emitSyncPing, isHost, myId, resetDriftGuard, setPlayingState]
  );

  const moveInQueue = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (!canControlNow()) return;
      const q = queueRef.current;
      const n = q.length;
      if (n < 2) return;
      const from = Math.max(0, Math.min(n - 1, fromIndex));
      const to = Math.max(0, Math.min(n - 1, toIndex));
      if (from === to) return;
      const next = [...q];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      commitQueue(next);
      broadcast({
        type: 'QUEUE_UPDATE',
        queue: next,
        currentId: currentIdRef.current,
        currentTime: controllerRef.current?.getCurrentTime() ?? 0,
        senderId: myId ?? '',
      });
    },
    [broadcast, canControlNow, commitQueue, myId]
  );

  const delegateController = useCallback(
    (peerId: string, role: Role) => {
      if (!isHost) return;
      // Keep the drive-mode snapshot in step with manual role changes so OFF
      // restores the host's latest choice instead of the pre-drive role.
      if (
        driveModeRef.current ||
        driveModeRoleBackupRef.current.has(peerId)
      ) {
        driveModeRoleBackupRef.current.set(peerId, role);
      }
      const target = participantsRef.current.find((p) => p.peerId === peerId);
      const norm = target ? normalizeName(target.name) : '';
      if (norm) {
        if (role === 'Controller') controllerMemoryRef.current.add(norm);
        else controllerMemoryRef.current.delete(norm);
      }
      const updated = dedupeParticipants(
        participantsRef.current.map((p) =>
          p.peerId === peerId ? { ...p, role } : p
        )
      );
      commitParticipants(updated);
      broadcast({ type: 'PARTICIPANTS', participants: updated, senderId: myId ?? '' });
    },
    [broadcast, commitParticipants, isHost, myId]
  );

  const onGuestJoined = useCallback(
    (peerId: string, name: string) => {
      if (!isHost) return;
      // Never key the participant/Controller memory by an empty name. A guest
      // that joins without one gets a stable peerId-based fallback instead.
      const fallbackName = `Guest-${peerId.slice(0, 4)}`;
      // Some transports (or direct callers) may hand us a non-string name at
      // runtime even though the type says otherwise; never call trim on it.
      const rawName =
        typeof name === 'string'
          ? name.trim().slice(0, MAX_CHAT_NAME_LENGTH)
          : '';
      // The host display suffix is reserved: strip it before comparing so
      // "Alice (Host)" cannot join as the host's display name.
      let displayName = stripReservedHostSuffix(rawName) || fallbackName;
      let norm = normalizeName(displayName);
      const existingSame = participantsRef.current.find((p) => p.peerId === peerId);
      if (existingSame && canonicalParticipantName(existingSame) === norm) {
        return;
      }
      // A guest must not take the host's base name. Host collisions use a
      // unique fallback instead of evicting the host.
      if (
        participantsRef.current.some(
          (p) => p.isHost && p.peerId !== peerId && canonicalParticipantName(p) === norm
        )
      ) {
        displayName = uniqueGuestFallbackName(
          fallbackName,
          participantsRef.current,
          peerId
        );
        norm = normalizeName(displayName);
      }
      const existingPeer = participantsRef.current.some(
        (p) => p.peerId === peerId
      );
      const sameNamePeer = participantsRef.current.find(
        (p) => !p.isHost && canonicalParticipantName(p) === norm && p.peerId !== peerId
      );
      // A new peer must never displace an already connected guest that has
      // the same canonical name. A same-peerId reconnect keeps the previous
      // behaviour of replacing the occupant of the requested name.
      const evictPeerId = existingPeer ? sameNamePeer?.peerId : undefined;
      // Controller memory restores a role only when nobody with that name is
      // still connected. Otherwise the newcomer could inherit the role from a
      // Controller who is still in the room.
      const rememberedRole: Role =
        !sameNamePeer && controllerMemoryRef.current.has(norm)
          ? 'Controller'
          : 'Viewer';
      if (sameNamePeer && !existingPeer) {
        displayName = uniqueGuestFallbackName(
          displayName,
          participantsRef.current,
          peerId,
          true
        );
        norm = normalizeName(displayName);
      }
      const role: Role = driveModeRef.current ? 'Controller' : rememberedRole;
      if (role === 'Controller') controllerMemoryRef.current.add(norm);
      const filtered = evictPeerId
        ? participantsRef.current.filter((p) => p.peerId !== peerId && p.peerId !== evictPeerId)
        : participantsRef.current.filter((p) => p.peerId !== peerId);
      const updated = dedupeParticipants([
        ...filtered,
        { peerId, name: displayName, isHost: false, role },
      ]);
      commitParticipants(updated);
      broadcast({ type: 'PARTICIPANTS', participants: updated, senderId: myId ?? '' });
      sendRoomStateTo(peerId, updated);
      if (currentMediaRef.current) {
        sendTo(peerId, {
          type: 'STATE_SNAPSHOT',
          platform: currentMediaRef.current.platform,
          videoId: currentMediaRef.current.videoId,
          currentTime: controllerRef.current?.getCurrentTime() ?? 0,
          isPlaying: controllerRef.current?.getIsPlaying() ?? false,
          queue: queueRef.current,
          currentId: currentIdRef.current,
          senderId: myId ?? '',
        });
      } else if (queueRef.current.length > 0) {
        sendTo(peerId, {
          type: 'QUEUE_UPDATE',
          queue: queueRef.current,
          currentId: currentIdRef.current,
          currentTime: 0,
          senderId: myId ?? '',
        });
      }
    },
    [broadcast, commitParticipants, isHost, myId, sendRoomStateTo, sendTo]
  );

  const onGuestLeft = useCallback(
    (peerId: string) => {
      // Read the leaver and their drive-mode snapshot before removing either
      // one. A drive-mode leaver without a snapshot joined during drive mode,
      // so their normal-mode role defaults to Viewer.
      const leaver = participantsRef.current.find((p) => p.peerId === peerId);
      const backupRole = driveModeRoleBackupRef.current.get(peerId);
      // Build the next list from the ref so the state update and the broadcast
      // carry exactly the same participants (the leaver must disappear from
      // every remaining guest's list immediately).
      const updated = dedupeParticipants(
        participantsRef.current.filter((p) => p.peerId !== peerId)
      );
      commitParticipants(updated);
      if (driveModeRef.current && leaver && backupRole !== 'Controller') {
        // The leaver was only promoted by drive mode. Drop the reconnect
        // memory now; OFF will no longer see them in participants to fix it.
        controllerMemoryRef.current.delete(normalizeName(leaver.name));
      }
      driveModeRoleBackupRef.current.delete(peerId);
      broadcast({
        type: 'PARTICIPANTS',
        participants: updated,
        senderId: myId ?? '',
      });
      // Stop treating the departed guest as still in the voice call.
      if (vcPeersRef.current.has(peerId)) {
        const next = new Set(vcPeersRef.current);
        next.delete(peerId);
        vcPeersRef.current = next;
        setVcPeers(next);
      }
      broadcast({
        type: 'VC_PEER',
        peerId,
        inVc: false,
        senderId: myId ?? '',
      });
      // Intentionally leave controllerMemoryRef untouched: it restores the
      // guest's role if they reconnect with the same name.
    },
    [broadcast, commitParticipants, myId]
  );

  const onHostLost = useCallback(() => {
    // A snapshot queued for the old host must not be applied after a lost
    // connection; it would replay an obsolete position once the player mounts.
    pendingSnapshotRef.current = null;
    vcActiveRef.current = false;
    vcPeersRef.current = new Set();
    setVcActiveState(false);
    setVcPeers(new Set());
    commitParticipants(
      participantsRef.current.filter((p) => p.peerId === myId)
    );
    // No host means no time authority and no more SYNC_PING corrections.
    remoteClockRef.current = null;
    resetDriftGuard(false);
    // A guest cannot leave drive mode without the host. Reset it locally so
    // the normal player is shown again; queue/current media are kept and the
    // host restores drive mode via DRIVE_MODE after reconnecting.
    if (!isHost) {
      driveModeRef.current = false;
      driveAudioOnlyRef.current = false;
      setDriveModeState(false);
      setDriveAudioOnlyState(false);
    }
  }, [commitParticipants, isHost, myId, resetDriftGuard]);

  const onGuestReady = useCallback(() => {
    broadcast({ type: 'REQUEST_STATE', senderId: myId ?? '' });
  }, [broadcast, myId]);

  /**
   * The player controller has just become available. Apply a snapshot that
   * arrived while it was still null (initial JOIN). The pending snapshot is
   * cleared before applying, so repeated ready notifications are no-ops.
   */
  const onControllerReady = useCallback(() => {
    // From now on snapshots for this controller instance are applied
    // immediately even if `isPositionReady` briefly reports false: it has
    // accepted commands once.
    const controller = controllerRef.current;
    readyControllerRef.current = controller;
    const pending = pendingSnapshotRef.current;
    if (!pending || !controller) return;
    // Consume the pending snapshot unconditionally: it is only valid for the
    // media that was current when it was recorded. A queue change while the
    // player was mounting leaves it stale and it must not be applied to the
    // newly mounted video. Use the synchronous refs so a queue update and the
    // ready notification in the same commit still resolve the new media.
    pendingSnapshotRef.current = null;
    if (pending.videoId !== resolveCurrentMedia()?.videoId) return;
    applyRemote(() => {
      controller.seekTo(pending.currentTime);
      if (pending.isPlaying) controller.play();
      else controller.pause();
    });
  }, [applyRemote, resolveCurrentMedia]);

  const setVcActive = useCallback(
    (active: boolean) => {
      vcActiveRef.current = active;
      setVcActiveState(active);
      broadcast({ type: 'VC_STATE', active, senderId: myId ?? '' });
    },
    [broadcast, myId]
  );

  const broadcastVcPeer = useCallback(
    (inVc: boolean) => {
      const id = myId ?? '';
      const next = new Set(vcPeersRef.current);
      if (inVc) next.add(id);
      else next.delete(id);
      vcPeersRef.current = next;
      setVcPeers(next);
      broadcast({ type: 'VC_PEER', peerId: id, inVc, senderId: id });
    },
    [broadcast, myId]
  );

  const sendChat = useCallback(
    (text: string) => {
      const trimmed = text.trim().slice(0, 500);
      if (!trimmed) return;
      const timestamp = Date.now();
      const id = `${myId}-${timestamp}-${Math.random().toString(36).slice(2, 8)}`;
      const name = getConfirmedSelfName().slice(0, MAX_CHAT_NAME_LENGTH);
      broadcast({
        type: 'CHAT_MESSAGE',
        peerId: myId ?? '',
        name,
        text: trimmed,
        timestamp,
        senderId: myId ?? '',
      });
      setChatState((prev) => {
        const next = [
          ...prev.messages,
          { id, peerId: myId ?? '', name, text: trimmed, timestamp },
        ];
        return {
          messages: next.length > 200 ? next.slice(next.length - 200) : next,
          total: prev.total + 1,
        };
      });
    },
    [broadcast, getConfirmedSelfName, myId]
  );

  const setMyNickname = useCallback(
    (name: string): boolean => {
      const rawTrimmed = name.trim();
      const trimmed = rawTrimmed.slice(0, MAX_CHAT_NAME_LENGTH);
      if (!trimmed) return false;
      if (!isHost) {
        // The host display suffix is reserved and must not be claimed by a
        // guest, even when the base name is otherwise unique.
        if (rawTrimmed.endsWith(HOST_NAME_SUFFIX)) return false;
        // On a guest this is only a rename request. Reject a known duplicate
        // locally so the host's silent NAME_UPDATE rejection cannot leave the
        // input and confirmed name out of sync until the next roster update.
        // Concurrent renames still fall through to the host's final check.
        const nextNorm = normalizeName(trimmed);
        if (
          participantsRef.current.some(
            (p) => p.peerId !== myId && canonicalParticipantName(p) === nextNorm
          )
        ) {
          return false;
        }
        // The host validates it (e.g. rejects a duplicate name) and the
        // resulting PARTICIPANTS broadcast is authoritative, so the local self
        // entry must not be updated optimistically.
        broadcast({ type: 'NAME_UPDATE', peerId: myId ?? '', name: trimmed, senderId: myId ?? '' });
        return true;
      }
      // The host builds its display name from the input. Strip a pasted
      // " (Host)" first so it cannot end up with the suffix twice.
      const hostBase = stripReservedHostSuffix(rawTrimmed).slice(
        0,
        MAX_CHAT_NAME_LENGTH
      );
      if (!hostBase) return false;
      const nextNorm = normalizeName(hostBase);
      // The host's chat display name is its base name without the " (Host)"
      // suffix. Reject a rename that would collide with another participant's
      // base name, otherwise two participants become indistinguishable.
      if (
        participantsRef.current.some(
          (p) => p.peerId !== myId && canonicalParticipantName(p) === nextNorm
        )
      ) {
        return false;
      }
      const selfName = `${hostBase} (Host)`;
      const updated = dedupeParticipants(
        participantsRef.current.map((p) =>
          p.peerId === myId ? { ...p, name: selfName } : p
        )
      );
      commitParticipants(updated);
      broadcast({ type: 'PARTICIPANTS', participants: updated, senderId: myId ?? '' });
      return true;
    },
    [broadcast, commitParticipants, isHost, myId]
  );

  const setDriveMode = useCallback(
    (enabled: boolean) => {
      if (!isHost) return;
      setDriveModeState(enabled);
      if (enabled) {
        // Remember the standard-mode roles on the OFF -> ON transition.
        // Re-enabling while already driving must not snapshot the promoted
        // Controller roles (or a peer who joined during drive mode).
        if (!driveModeRef.current) {
          participantsRef.current.forEach((p) => {
            if (p.isHost) return;
            driveModeRoleBackupRef.current.set(p.peerId, p.role);
          });
        }
        const updated = dedupeParticipants(
          participantsRef.current.map((p) =>
            p.isHost ? p : { ...p, role: 'Controller' as Role }
          )
        );
        updated.forEach((p) => {
          if (!p.isHost) controllerMemoryRef.current.add(normalizeName(p.name));
        });
        commitParticipants(updated);
        broadcast({ type: 'PARTICIPANTS', participants: updated, senderId: myId ?? '' });
      } else {
        const updated = dedupeParticipants(
          participantsRef.current.map((p) => {
            if (p.isHost) return p;
            const role = driveModeRoleBackupRef.current.get(p.peerId) ?? 'Viewer';
            return { ...p, role };
          })
        );
        // controllerMemoryRef must mirror the restored roles; otherwise a
        // reconnecting Viewer would inherit the drive-mode Controller memory.
        updated.forEach((p) => {
          if (p.isHost) return;
          const norm = normalizeName(p.name);
          if (p.role === 'Controller') controllerMemoryRef.current.add(norm);
          else controllerMemoryRef.current.delete(norm);
        });
        driveModeRoleBackupRef.current.clear();
        commitParticipants(updated);
        broadcast({ type: 'PARTICIPANTS', participants: updated, senderId: myId ?? '' });
      }
      broadcast({
        type: 'DRIVE_MODE',
        enabled,
        audioOnly: driveAudioOnlyRef.current,
        senderId: myId ?? '',
      });
    },
    [broadcast, commitParticipants, isHost, myId]
  );

  const setDriveAudioOnly = useCallback(
    (audioOnly: boolean) => {
      if (!isHost) return;
      setDriveAudioOnlyState(audioOnly);
      broadcast({
        type: 'DRIVE_MODE',
        enabled: driveModeRef.current,
        audioOnly,
        senderId: myId ?? '',
      });
    },
    [broadcast, isHost, myId]
  );

  /**
   * Manual fallback escape hatch (shown in the player overlay while a hold is
   * active): align to the host's latest predicted position once and re-enable
   * automatic correction. Works while buffering — the player queues the seek
   * instead of restarting its load.
   */
  const resyncNow = useCallback(() => {
    const at = Date.now();
    const guard = driftGuardRef.current!;
    const controller = controllerRef.current;
    const clock = remoteClockRef.current;
    guard.clearHold();
    publishFallbackLevel(at);
    if (!controller) return;
    if (clock?.buffering) {
      // The host's position is frozen while it rebuffers, so predicting
      // forward would seek past where the host actually stopped. Wait for the
      // next playable (non-buffering) ping and align to its real position.
      resyncForceSeekRef.current = true;
      resyncBoostRef.current = true;
      markResyncPending();
      return;
    }
    const target = predictRemoteTime(clock, at);
    if (target == null) {
      // No authoritative host timestamp yet: ask for a fresh snapshot instead
      // of guessing a position.
      broadcast({ type: 'REQUEST_STATE', senderId: myId ?? '' });
      return;
    }
    guard.noteSeek(at);
    // One follow-up correction is allowed against the base tolerance, because
    // the resync seek itself can buffer and leave the guest behind again.
    resyncBoostRef.current = true;
    markResyncPending();
    setCurrentTime(target);
    applyRemote(() => {
      controller.seekTo(target);
      if (clock?.isPlaying) controller.play();
      else controller.pause();
    });
  }, [applyRemote, broadcast, markResyncPending, myId, publishFallbackLevel]);

  // Host is the time authority: periodically broadcast SYNC_PING to all guests.
  // In drive mode guests don't render video, so skip pings to save bandwidth.
  useEffect(() => {
    if (!isHost || !connected || driveMode) return;
    const id = window.setInterval(() => {
      emitSyncPing();
    }, SYNC_PING_INTERVAL);
    return () => window.clearInterval(id);
  }, [isHost, connected, driveMode, emitSyncPing]);

  // Preload next queue item's thumbnail for drive-mode buffering.
  useEffect(() => {
    if (!driveMode || !isHost || !currentId) return;
    const idx = queue.findIndex((q) => q.id === currentId);
    const next = queue[idx + 1];
    if (!next) return;
    const thumb =
      next.platform === 'youtube'
        ? `https://i.ytimg.com/vi/${next.videoId}/hqdefault.jpg`
        : next.platform === 'niconico'
          ? nicoThumbnailUrl(next.videoId)
          : null;
    if (!thumb) return;
    const img = new Image();
    img.src = thumb;
  }, [driveMode, isHost, queue, currentId]);

  const myEntry = participants.find((p) => p.peerId === myId);
  const myRole: Role = myEntry?.role ?? (isHost ? 'Host' : 'Viewer');
  const canControl = driveMode ? true : isHost || myRole === 'Controller';
  const canQueue = driveMode ? true : canControl;

  return {
    controllerRef,
    isRemoteSyncingRef,
    participants,
    myRole,
    canControl,
    canQueue,
    driveMode,
    driveAudioOnly,
    currentMedia,
    queue,
    currentId,
    isPlaying,
    hasReceivedRoomState,
    playForGesture,
    currentTime,
    syncFallbackLevel,
    syncResyncing,
    syncToleranceLag,
    resyncNow,
    handleIncoming,
    reportLocalEvent,
    localSeek,
    localLoadMedia,
    titles,
    goToItem,
    goNext,
    goPrevious,
    removeFromQueue,
    moveInQueue,
    delegateController,
    setMyNickname,
    onGuestJoined,
    onGuestLeft,
    onHostLost,
    onGuestReady,
    onControllerReady,
    vcActive,
    vcPeers,
    setVcActive,
    broadcastVcPeer,
    setDriveMode,
    setDriveAudioOnly,
    chat,
    chatSeq,
    sendChat,
  };
}
