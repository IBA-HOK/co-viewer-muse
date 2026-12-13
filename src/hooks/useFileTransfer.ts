import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  LocalMediaIntegrity,
  LocalMediaMeta,
  FileTransferStatus,
} from '../types';
import type {
  TransportFileChannel,
  TransportFileChannelEvent,
} from '../transport/types';
import {
  computeLocalMediaIntegrity,
  probeLocalMedia,
  verifyLocalMediaIntegrity,
  LOCAL_DURATION_TOLERANCE_SEC,
} from '../localFile';
import {
  PREFETCH_BUFFER_HIGH_WATER,
  PREFETCH_CHUNK_DELAY_MS,
  PREVIEW_GENERATION_TIMEOUT_MS,
  TRANSFER_BUFFER_HIGH_WATER,
  TRANSFER_CHUNK_SIZE,
  createTransferId,
  decodeChunkFrame,
  encodeChunkFrame,
  getMaxTransferBytes,
  isFileControlMessage,
  transferPriority,
  type FileControlMessage,
  type FileOfferPurpose,
  type FileOfferRendition,
  type FileTransferCancelReason,
} from '../transfer/fileTransfer';
import {
  createMediaStreamReceiver,
  isStreamingSupported,
  type MediaStreamReceiver,
} from '../transfer/mediaStream';
import {
  generatePreviewRendition,
  type PreviewRendition,
} from '../transfer/preview';

export interface CurrentLocalFile {
  videoId: string;
  file: File;
  meta: LocalMediaMeta;
}

export interface UseFileTransferOptions {
  /** False for MQTT mode, which has no binary side channel for distribution. */
  enabled: boolean;
  isHost: boolean;
  myId: string | null;
  /** Guest's host peer id (room id in PeerJS). */
  hostPeerId: string | null;
  /** Other participants the host sends to (empty for guests). */
  peers: string[];
  /** Host: the local item currently in the queue. */
  currentLocal: CurrentLocalFile | null;
  /** Host: the next local item, prefetched in the background (#82). */
  prefetchLocal?: CurrentLocalFile | null;
  /**
   * Host: every queued local item with a bound file. All of them are
   * distributed to guests in the background (paced, lowest priority), so a
   * guest never has to pick the same file manually. Supersedes
   * `prefetchLocal` when provided.
   */
  queuedLocals?: CurrentLocalFile[];
  /** Guest: videoId of the local item the host is currently playing. */
  activeVideoId: string | null;
  /** Guest: videoId of the next local item to receive in the background. */
  prefetchVideoId?: string | null;
  /**
   * Guest: videoIds of every local item in the queue. Background offers for
   * any of them are accepted and stored until the item becomes current.
   * Supersedes `prefetchVideoId` when provided.
   */
  queuedVideoIds?: string[];
  /** Guest: false once the host connection is known to be down. */
  connectionAlive?: boolean;
  /** Guest: does this device already have a verified copy bound? */
  hasLocalFile: (videoId: string) => boolean;
  channel: TransportFileChannel | null;
  onFileReceived: (videoId: string, file: File, meta: LocalMediaMeta) => void;
  /**
   * Guest: progressive playback is possible. The MediaSource object URL is
   * owned (and revoked) by the receiver in this hook; App must not revoke it.
   */
  onStreamingReady?: (
    videoId: string,
    url: string,
    meta: LocalMediaMeta
  ) => void;
  /** Guest: streaming stopped (MSE failure or cancellation). */
  onStreamingEnded?: (videoId: string) => void;
  /** Test hook / alternate rendition generator (#83). */
  createPreview?: (
    file: File,
    meta: LocalMediaMeta
  ) => Promise<PreviewRendition | null>;
  /** Test hook: override the preview generation safety net. */
  previewTimeoutMs?: number;
  /** Test hook: override background prefetch pacing. */
  prefetchChunkDelayMs?: number;
  /** Test hook; production uses a mobile-aware cap. */
  maxBytes?: number;
}

export interface UseFileTransferResult {
  /** Status of the currently playing item's full transfer (unchanged UI API). */
  status: FileTransferStatus;
  /** Status of the low-resolution preview transfer (no-op when unsupported). */
  previewStatus: FileTransferStatus;
  /** Status of the background prefetch transfer. */
  prefetchStatus: FileTransferStatus;
  /** Ask the host to re-offer the current item (verification failure / error). */
  retry: () => void;
  /** Cancel the current offer/transfer. */
  cancel: () => void;
  /**
   * Dismiss a terminal (error / cancelled) transfer and return to idle.
   * An in-flight transfer is still cancelled via `cancel`.
   */
  dismiss: () => void;
}

interface OutgoingTransfer {
  key: string;
  peerId: string;
  transferId: number;
  videoId: string;
  file: File;
  meta: LocalMediaMeta;
  integrity: LocalMediaIntegrity;
  purpose: FileOfferPurpose;
  rendition: FileOfferRendition;
  previewFirst: boolean;
  offset: number;
  offered: boolean;
  cancelled: boolean;
  sending: boolean;
}

interface IncomingTransfer {
  key: string;
  peerId: string;
  transferId: number;
  videoId: string;
  meta: LocalMediaMeta;
  integrity: LocalMediaIntegrity;
  totalBytes: number;
  chunks: ArrayBuffer[];
  receivedBytes: number;
  cancelled: boolean;
  purpose: FileOfferPurpose;
  rendition: FileOfferRendition;
  previewFirst: boolean;
  /** FILE_END was received; only verification is still running. */
  finished: boolean;
  /** Present only while MSE progressive playback is active. */
  streaming: MediaStreamReceiver | null;
  /** The MediaSource URL has been handed to the player. */
  streamingAnnounced: boolean;
  /** sourceopen has fired and the SourceBuffer accepts appends. */
  streamingReady: boolean;
}

export interface PartialTransfer {
  videoId: string;
  totalBytes: number;
  chunks: ArrayBuffer[];
  receivedBytes: number;
}

/** Upper bound for resumed bytes kept across an interrupted transfer. */
export const PARTIAL_TRANSFER_MAX_BYTES = 64 * 1024 * 1024;
/** Upper bound for the number of interrupted-transfer entries. */
export const PARTIAL_TRANSFER_MAX_ENTRIES = 8;

/**
 * Store an interrupted transfer's bytes, evicting the oldest entries while
 * keeping the active and prefetched items resident whenever possible.
 */
export function storePartialTransfer(
  partials: Map<string, PartialTransfer>,
  key: string,
  partial: PartialTransfer,
  protectedVideoIds: ReadonlyArray<string | null | undefined> = []
): void {
  // Move an existing entry to the end so Map insertion order is LRU order.
  partials.delete(key);
  partials.set(key, partial);

  const protectedIds = new Set(
    protectedVideoIds.filter((videoId): videoId is string => !!videoId)
  );
  const overLimit = () => {
    if (partials.size > PARTIAL_TRANSFER_MAX_ENTRIES) return true;
    let totalBytes = 0;
    for (const entry of partials.values()) {
      totalBytes += entry.receivedBytes;
    }
    return totalBytes > PARTIAL_TRANSFER_MAX_BYTES;
  };

  // First drop entries for videos the queue no longer needs.
  for (const [entryKey, entry] of [...partials]) {
    if (!overLimit()) return;
    if (protectedIds.has(entry.videoId)) continue;
    partials.delete(entryKey);
  }
  // Even the protected entries can exceed the cap (e.g. an oversized file);
  // fall back to dropping the least recently used ones.
  for (const entryKey of [...partials.keys()]) {
    if (!overLimit()) return;
    partials.delete(entryKey);
  }
}

function removePartialsForVideo(
  partials: Map<string, PartialTransfer>,
  videoId: string
): void {
  for (const [key, partial] of [...partials]) {
    if (partial.videoId === videoId) partials.delete(key);
  }
}

interface KeptPreview {
  receiver: MediaStreamReceiver;
  ready: boolean;
}

const sleep = (ms: number): Promise<void> =>
  ms <= 0
    ? Promise.resolve()
    : new Promise((resolve) => setTimeout(resolve, ms));

function transferKey(
  purpose: FileOfferPurpose,
  rendition: FileOfferRendition,
  peerId: string,
  videoId: string
): string {
  return `${purpose}:${rendition}:${peerId}:${videoId}`;
}

function partialKey(
  purpose: FileOfferPurpose,
  rendition: FileOfferRendition,
  videoId: string
): string {
  return `${purpose}:${rendition}:${videoId}`;
}

function statusFromOffer(
  videoId: string,
  meta: LocalMediaMeta,
  phase: 'offering' | 'transferring',
  receivedBytes = 0
): FileTransferStatus {
  if (phase === 'offering') {
    return { phase: 'offering', videoId, meta };
  }
  return {
    phase: 'transferring',
    videoId,
    meta,
    receivedBytes,
    totalBytes: meta.sizeBytes,
  };
}

/**
 * Host: the background-distribution set — every queued local item except the
 * one currently playing (that one uses the playback purpose). Falls back to
 * the single next-item prefetch when no queue list is provided.
 */
function backgroundLocals(opts: UseFileTransferOptions): CurrentLocalFile[] {
  const queued =
    opts.queuedLocals ??
    (opts.prefetchLocal ? [opts.prefetchLocal] : []);
  const seen = new Set<string>();
  return queued.filter((local) => {
    if (local.videoId === opts.currentLocal?.videoId) return false;
    if (seen.has(local.videoId)) return false;
    seen.add(local.videoId);
    return true;
  });
}

/** Guest: videoIds whose background offers are accepted. */
function backgroundVideoIds(opts: UseFileTransferOptions): Set<string> {
  const ids = new Set(opts.queuedVideoIds ?? []);
  if (opts.prefetchVideoId) ids.add(opts.prefetchVideoId);
  return ids;
}

/**
 * Host-orchestrated file distribution for the PeerJS transport.
 *
 * The host never sends file bytes over the sync connection: control frames and
 * chunks use a dedicated labelled DataConnection exposed by
 * `transport.fileChannel`. Guests can only receive: every queued local item
 * is distributed in the background, so there is no manual file picking.
 *
 * Three transfer purposes share the same connection and protocol:
 * - `playback` + `full`: the current item (#80/#81).
 * - `playback` + `preview`: the 240p rendition sent first (#83).
 * - `prefetch` + `full`: queued items, paced in the background (#82).
 */
export function useFileTransfer(
  opts: UseFileTransferOptions
): UseFileTransferResult {
  const {
    enabled,
    isHost,
    myId,
    hostPeerId,
    peers,
    currentLocal,
    prefetchLocal = null,
    queuedLocals,
    activeVideoId,
    prefetchVideoId = null,
    queuedVideoIds,
    connectionAlive = true,
    channel,
    maxBytes,
  } = opts;

  const [status, setStatus] = useState<FileTransferStatus>({ phase: 'idle' });
  const [previewStatus, setPreviewStatus] = useState<FileTransferStatus>({
    phase: 'idle',
  });
  const [prefetchStatus, setPrefetchStatus] = useState<FileTransferStatus>({
    phase: 'idle',
  });
  /** Incremented on every host file-channel open to retry the reconcile. */
  const [channelEpoch, setChannelEpoch] = useState(0);

  const outgoingRef = useRef<Map<string, OutgoingTransfer>>(new Map());
  /**
   * Host: peerId + videoId pairs the guest cancelled explicitly. A file
   * channel reconnect must not silently resume these; only FILE_REQUEST or a
   * queue change clears the suppression.
   */
  const suppressedOffersRef = useRef<Set<string>>(new Set());
  const incomingRef = useRef<Map<number, IncomingTransfer>>(new Map());
  const partialsRef = useRef<Map<string, PartialTransfer>>(new Map());
  /** Completed preview receivers whose URL is still used for playback. */
  const keptPreviewRef = useRef<Map<string, KeptPreview>>(new Map());
  const lastPeerRef = useRef<string | null>(null);
  const pendingRequestRef = useRef<string | null>(null);
  /** Playback offers the guest cancelled before they arrived (#167). */
  const cancelledOffersRef = useRef<Set<string>>(new Set());
  const offeringRef = useRef<Set<string>>(new Set());
  const statusRef = useRef<FileTransferStatus>({ phase: 'idle' });
  const previewStatusRef = useRef<FileTransferStatus>({ phase: 'idle' });
  const prefetchStatusRef = useRef<FileTransferStatus>({ phase: 'idle' });
  const progressAtRef = useRef<Map<number, number>>(new Map());
  /** Receivers that exist outside the current incoming entry (e.g. finishing). */
  const streamingReceiversRef = useRef<Set<MediaStreamReceiver>>(new Set());
  const previewCacheRef = useRef<{
    videoId: string;
    file: File;
    promise: Promise<PreviewRendition | null>;
  } | null>(null);

  const optsRef = useRef(opts);
  optsRef.current = opts;

  const setStatusSafe = useCallback((next: FileTransferStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);
  const setPreviewStatusSafe = useCallback((next: FileTransferStatus) => {
    previewStatusRef.current = next;
    setPreviewStatus(next);
  }, []);
  const setPrefetchStatusSafe = useCallback((next: FileTransferStatus) => {
    prefetchStatusRef.current = next;
    setPrefetchStatus(next);
  }, []);

  const removeReceiver = useCallback((receiver: MediaStreamReceiver) => {
    streamingReceiversRef.current.delete(receiver);
  }, []);

  /**
   * Abort a receiver and forget it. The receiver owns the MediaSource object
   * URL, so no caller revokes it separately.
   */
  const stopStreaming = useCallback(
    (incoming: IncomingTransfer, notifyApp: boolean) => {
      const receiver = incoming.streaming;
      if (!receiver) return;
      incoming.streaming = null;
      removeReceiver(receiver);
      receiver.abort();
      const wasAnnounced = incoming.streamingAnnounced;
      incoming.streamingAnnounced = false;
      incoming.streamingReady = false;
      if (notifyApp && wasAnnounced) {
        optsRef.current.onStreamingEnded?.(incoming.videoId);
      }
    },
    [removeReceiver]
  );

  const stopKeptPreview = useCallback(
    (videoId: string, notifyApp: boolean) => {
      const kept = keptPreviewRef.current.get(videoId);
      if (!kept) return;
      keptPreviewRef.current.delete(videoId);
      removeReceiver(kept.receiver);
      const wasReady = kept.ready;
      kept.receiver.abort();
      if (notifyApp && wasReady) {
        optsRef.current.onStreamingEnded?.(videoId);
      }
    },
    [removeReceiver]
  );

  const peersKey = peers.join(',');

  const sendControl = useCallback(
    (peerId: string, message: FileControlMessage): boolean => {
      const ch = optsRef.current.channel;
      if (!ch) return false;
      const sent = ch.send(peerId, message);
      if (!sent) {
        ch.open(peerId);
        if (ch.isOpen(peerId)) return ch.send(peerId, message);
      }
      return sent;
    },
    []
  );

  const cancelIncoming = useCallback(
    (
      incoming: IncomingTransfer,
      reason: FileTransferCancelReason,
      notifyHost: boolean
    ) => {
      if (incoming.cancelled) return;
      incoming.cancelled = true;
      incomingRef.current.delete(incoming.transferId);
      stopStreaming(incoming, true);
      if (notifyHost) {
        sendControl(incoming.peerId, {
          type: 'FILE_CANCEL',
          transferId: incoming.transferId,
          reason,
        });
      }
      if (incoming.purpose === 'prefetch') {
        // A prefetch that becomes current while still in flight can resume as
        // a playback transfer instead of restarting from zero.
        if (reason === 'queue-changed' && incoming.chunks.length > 0) {
          storePartialTransfer(
            partialsRef.current,
            partialKey('playback', 'full', incoming.videoId),
            {
              videoId: incoming.videoId,
              totalBytes: incoming.totalBytes,
              chunks: incoming.chunks,
              receivedBytes: incoming.receivedBytes,
            },
            [
              optsRef.current.activeVideoId,
              optsRef.current.prefetchVideoId,
              ...(optsRef.current.queuedVideoIds ?? []),
            ]
          );
        }
        setPrefetchStatusSafe({
          phase: 'cancelled',
          videoId: incoming.videoId,
          meta: incoming.meta,
          reason,
        });
        return;
      }
      if (incoming.rendition === 'preview') {
        setPreviewStatusSafe({
          phase: 'cancelled',
          videoId: incoming.videoId,
          meta: incoming.meta,
          reason,
        });
        return;
      }
      setStatusSafe({
        phase: 'cancelled',
        videoId: incoming.videoId,
        meta: incoming.meta,
        reason,
      });
    },
    [sendControl, setPrefetchStatusSafe, setPreviewStatusSafe, setStatusSafe, stopStreaming]
  );

  const cancelOutgoingEntry = useCallback(
    (entry: OutgoingTransfer, reason: FileTransferCancelReason) => {
      if (entry.cancelled) return;
      entry.cancelled = true;
      outgoingRef.current.delete(entry.key);
      const ch = optsRef.current.channel;
      if (ch) {
        ch.send(entry.peerId, {
          type: 'FILE_CANCEL',
          transferId: entry.transferId,
          reason,
        });
      }
    },
    []
  );

  /** True while a higher-priority transfer to the same peer still has bytes. */
  const hasHigherPrioritySender = useCallback((entry: OutgoingTransfer) => {
    const priority = transferPriority(entry.purpose, entry.rendition);
    for (const other of outgoingRef.current.values()) {
      if (other === entry || other.cancelled) continue;
      if (other.peerId !== entry.peerId || !other.sending) continue;
      if (other.offset >= other.file.size) continue;
      if (transferPriority(other.purpose, other.rendition) > priority) {
        return true;
      }
    }
    return false;
  }, []);

  /**
   * True while the captured local file is still the item this offer is for.
   * Both checks read the latest props: an offer may have awaited integrity /
   * preview generation while the queue moved on (#136).
   */
  const isOfferStillCurrent = useCallback(
    (
      local: CurrentLocalFile,
      offer: {
        purpose: FileOfferPurpose;
        rendition: FileOfferRendition;
      }
    ): boolean => {
      const currentOpts = optsRef.current;
      if (offer.purpose === 'prefetch') {
        return backgroundLocals(currentOpts).some(
          (queued) =>
            queued.videoId === local.videoId && queued.file === local.file
        );
      }
      const current = currentOpts.currentLocal;
      if (!current || current.videoId !== local.videoId) return false;
      // The preview rendition is a different File derived from the item, so
      // only its videoId can be checked; a full offer must still be the same
      // file (the queue may have replaced the file under the same videoId).
      if (offer.rendition === 'full') return current.file === local.file;
      return true;
    },
    []
  );

  const startSending = useCallback(
    async (entry: OutgoingTransfer) => {
      const ch = optsRef.current.channel;
      if (!ch || entry.sending || entry.cancelled) return;
      entry.sending = true;
      const isPrefetch = entry.purpose === 'prefetch';
      const delayMs = isPrefetch
        ? (optsRef.current.prefetchChunkDelayMs ?? PREFETCH_CHUNK_DELAY_MS)
        : 0;
      const highWater = isPrefetch
        ? PREFETCH_BUFFER_HIGH_WATER
        : TRANSFER_BUFFER_HIGH_WATER;
      let failures = 0;
      try {
        while (!entry.cancelled && entry.offset < entry.file.size) {
          if (!ch.isOpen(entry.peerId)) {
            entry.cancelled = true;
            break;
          }
          // Preview unlocks playback; the current full file comes next; a
          // background prefetch always yields to either of them.
          while (
            !entry.cancelled &&
            hasHigherPrioritySender(entry)
          ) {
            await sleep(20);
          }
          if (entry.cancelled) break;
          const end = Math.min(
            entry.offset + TRANSFER_CHUNK_SIZE,
            entry.file.size
          );
          const payload = await entry.file
            .slice(entry.offset, end)
            .arrayBuffer();
          if (entry.cancelled) break;
          const frame = encodeChunkFrame(entry.transferId, entry.offset, payload);
          if (!ch.send(entry.peerId, frame)) {
            failures += 1;
            if (failures > 80) {
              entry.cancelled = true;
              break;
            }
            ch.open(entry.peerId);
            await sleep(25);
            continue;
          }
          failures = 0;
          entry.offset = end;
          // Never queue the whole file in the DataChannel: wait until the
          // browser's buffer is back under the low-water mark.
          while (
            !entry.cancelled &&
            ch.bufferedAmount(entry.peerId) >= highWater
          ) {
            await sleep(20);
          }
          if (isPrefetch) await sleep(delayMs);
        }
        if (!entry.cancelled && entry.offset >= entry.file.size) {
          ch.send(entry.peerId, {
            type: 'FILE_END',
            transferId: entry.transferId,
          });
        }
      } finally {
        entry.sending = false;
      }
    },
    [hasHigherPrioritySender]
  );

  const offerToPeer = useCallback(
    async (
      peerId: string,
      local: CurrentLocalFile,
      offer: {
        purpose: FileOfferPurpose;
        rendition: FileOfferRendition;
        previewFirst?: boolean;
        force?: boolean;
      }
    ) => {
      const currentOpts = optsRef.current;
      if (!currentOpts.enabled || !currentOpts.isHost || !currentOpts.channel) {
        return;
      }
      const limit = currentOpts.maxBytes ?? getMaxTransferBytes();
      if (
        !local.meta.sizeBytes ||
        local.meta.sizeBytes > limit ||
        local.file.size > limit
      ) {
        return;
      }
      const key = transferKey(
        offer.purpose,
        offer.rendition,
        peerId,
        local.videoId
      );
      const existing = outgoingRef.current.get(key);
      if (existing && !offer.force) {
        if (!existing.cancelled && existing.file === local.file) return;
      }
      if (existing) cancelOutgoingEntry(existing, 'queue-changed');
      const guardKey = `${key}:${local.file.size}`;
      if (offeringRef.current.has(guardKey)) return;
      offeringRef.current.add(guardKey);
      try {
        let integrity = local.meta.integrity;
        if (!integrity) {
          try {
            integrity = await computeLocalMediaIntegrity(local.file);
          } catch {
            // Verification is mandatory; never offer an unverifiable file.
            console.warn('[fileTransfer] cannot fingerprint the file; not offering');
            return;
          }
        }
        // The await above may have raced a queue change, channel close or
        // disable. Never create/send an offer for a stale local item.
        const latestOpts = optsRef.current;
        if (
          !latestOpts.enabled ||
          !latestOpts.isHost ||
          !latestOpts.channel ||
          !isOfferStillCurrent(local, offer)
        ) {
          return;
        }
        const meta: LocalMediaMeta = { ...local.meta, integrity };
        const entry: OutgoingTransfer = {
          key,
          peerId,
          transferId: createTransferId(),
          videoId: local.videoId,
          file: local.file,
          meta,
          integrity,
          purpose: offer.purpose,
          rendition: offer.rendition,
          previewFirst: offer.previewFirst === true,
          offset: 0,
          offered: false,
          cancelled: false,
          sending: false,
        };
        outgoingRef.current.set(key, entry);
        const message: FileControlMessage = {
          type: 'FILE_OFFER',
          transferId: entry.transferId,
          videoId: local.videoId,
          meta,
          totalBytes: local.file.size,
          integrity,
          purpose: entry.purpose,
          rendition: entry.rendition,
          previewFirst: entry.previewFirst,
        };
        const ch = latestOpts.channel;
        entry.offered = ch.send(peerId, message);
        if (!entry.offered) ch.open(peerId);
      } finally {
        offeringRef.current.delete(guardKey);
      }
    },
    [cancelOutgoingEntry, isOfferStillCurrent]
  );

  const getPreviewFor = useCallback(
    (local: CurrentLocalFile): Promise<PreviewRendition | null> => {
      // Never decode a file the transfer limit will reject anyway: WebCodecs
      // has to read the whole file and can exhaust memory on huge videos.
      const limit = optsRef.current.maxBytes ?? getMaxTransferBytes();
      if (local.file.size > limit || local.meta.sizeBytes > limit) {
        return Promise.resolve(null);
      }
      const cached = previewCacheRef.current;
      if (
        cached &&
        cached.videoId === local.videoId &&
        cached.file === local.file
      ) {
        return cached.promise;
      }
      const generator =
        optsRef.current.createPreview ??
        ((file: File, meta: LocalMediaMeta) =>
          generatePreviewRendition(file, meta, {
            timeoutMs:
              optsRef.current.previewTimeoutMs ?? PREVIEW_GENERATION_TIMEOUT_MS,
          }));
      const promise = generator(local.file, local.meta).catch(() => null);
      previewCacheRef.current = {
        videoId: local.videoId,
        file: local.file,
        promise,
      };
      return promise;
    },
    []
  );

  const handleIncomingData = useCallback(
    (peerId: string, data: unknown) => {
      const currentOpts = optsRef.current;

      // Guests only trust the dedicated file channel from their host. Anyone
      // else who opens a labelled connection (e.g. another guest) must not be
      // able to offer files or manipulate an in-flight transfer.
      if (!currentOpts.isHost) {
        const hostId = currentOpts.hostPeerId;
        if (!hostId || peerId !== hostId) return;
      }

      if (isFileControlMessage(data)) {
        if (currentOpts.isHost) {
          switch (data.type) {
            case 'FILE_ACCEPT': {
              if (!currentOpts.peers.includes(peerId)) break;
              const entry = Array.from(outgoingRef.current.values()).find(
                (candidate) =>
                  candidate.transferId === data.transferId &&
                  candidate.peerId === peerId
              );
              if (!entry || entry.cancelled) break;
              if (data.offset > entry.file.size) break;
              entry.offset = data.offset;
              void startSending(entry);
              break;
            }
            case 'FILE_CANCEL': {
              if (!currentOpts.peers.includes(peerId)) break;
              const entry = Array.from(outgoingRef.current.values()).find(
                (candidate) => candidate.transferId === data.transferId
              );
              if (!entry || entry.peerId !== peerId) break;
              if (data.reason === 'user') {
                suppressedOffersRef.current.add(`${peerId}:${entry.videoId}`);
              }
              entry.cancelled = true;
              outgoingRef.current.delete(entry.key);
              break;
            }
            case 'FILE_REQUEST': {
              if (!currentOpts.peers.includes(peerId)) break;
              // An explicit retry lifts the user-cancel suppression.
              suppressedOffersRef.current.delete(`${peerId}:${data.videoId}`);
              const local =
                currentOpts.currentLocal?.videoId === data.videoId
                  ? currentOpts.currentLocal
                  : (backgroundLocals(currentOpts).find(
                      (queued) => queued.videoId === data.videoId
                    ) ?? null);
              if (!local) break;
              const preview = previewCacheRef.current;
              const isRequestStillCurrent = (): boolean => {
                const latest = optsRef.current;
                const stillQueued =
                  (latest.currentLocal?.videoId === local.videoId &&
                    latest.currentLocal?.file === local.file) ||
                  backgroundLocals(latest).some(
                    (queued) =>
                      queued.videoId === local.videoId &&
                      queued.file === local.file
                  );
                return (
                  latest.enabled &&
                  latest.isHost &&
                  !!latest.channel &&
                  latest.peers.includes(peerId) &&
                  stillQueued
                );
              };
              void (async () => {
                if (preview && preview.videoId === local.videoId) {
                  const rendition = await preview.promise;
                  if (!isRequestStillCurrent()) return;
                  if (!rendition) {
                    await offerToPeer(peerId, local, {
                      purpose: 'playback',
                      rendition: 'full',
                      previewFirst: false,
                      force: true,
                    });
                    return;
                  }
                  await offerToPeer(
                    peerId,
                    {
                      videoId: local.videoId,
                      file: rendition.file,
                      meta: rendition.meta,
                    },
                    {
                      purpose: 'playback',
                      rendition: 'preview',
                      force: true,
                    }
                  );
                  if (!isRequestStillCurrent()) return;
                  await offerToPeer(peerId, local, {
                    purpose: 'playback',
                    rendition: 'full',
                    previewFirst: true,
                    force: true,
                  });
                  return;
                }
                if (!isRequestStillCurrent()) return;
                await offerToPeer(peerId, local, {
                  purpose: 'playback',
                  rendition: 'full',
                  previewFirst: false,
                  force: true,
                });
              })();
              break;
            }
            default:
              break;
          }
          return;
        }

        // Guest side.
        switch (data.type) {
          case 'FILE_OFFER': {
            if (!currentOpts.enabled) return;
            lastPeerRef.current = peerId;
            const purpose: FileOfferPurpose = data.purpose ?? 'playback';
            const rendition: FileOfferRendition = data.rendition ?? 'full';
            const previewFirst = data.previewFirst === true;
            const isPrefetch = purpose === 'prefetch';
            const isPreview = rendition === 'preview';

            if (isPrefetch) {
              if (!backgroundVideoIds(currentOpts).has(data.videoId)) {
                sendControl(peerId, {
                  type: 'FILE_CANCEL',
                  transferId: data.transferId,
                  reason: 'queue-changed',
                });
                return;
              }
            } else if (currentOpts.activeVideoId !== data.videoId) {
              // A stale playback offer from a previous queue item.
              sendControl(peerId, {
                type: 'FILE_CANCEL',
                transferId: data.transferId,
                reason: 'queue-changed',
              });
              return;
            }

            if (!isPrefetch && cancelledOffersRef.current.has(data.videoId)) {
              // The user cancelled while waiting for this retry's offer (#167).
              sendControl(peerId, {
                type: 'FILE_CANCEL',
                transferId: data.transferId,
                reason: 'user',
              });
              return;
            }

            if (
              data.meta.sizeBytes !== data.totalBytes ||
              data.totalBytes <= 0
            ) {
              sendControl(peerId, {
                type: 'FILE_CANCEL',
                transferId: data.transferId,
                reason: 'verification-failed',
              });
              return;
            }
            const limit = currentOpts.maxBytes ?? getMaxTransferBytes();
            if (data.totalBytes > limit) {
              sendControl(peerId, {
                type: 'FILE_CANCEL',
                transferId: data.transferId,
                reason: 'too-large',
              });
              if (isPrefetch) {
                // Prefetch is optional: never turn a future item into an
                // error banner before it is even current.
                setPrefetchStatusSafe({ phase: 'idle' });
                return;
              }
              setStatusSafe({
                phase: 'error',
                videoId: data.videoId,
                meta: data.meta,
                message: 'ファイルが大きすぎるため配布できません。',
                retryable: false,
              });
              return;
            }
            if (currentOpts.hasLocalFile(data.videoId)) {
              sendControl(peerId, {
                type: 'FILE_CANCEL',
                transferId: data.transferId,
                reason: 'already-have',
              });
              if (isPrefetch) {
                setPrefetchStatusSafe({ phase: 'idle' });
              } else if (data.videoId === currentOpts.activeVideoId) {
                // This client already has the verified full copy bound; keep
                // the ready state instead of flashing back to idle.
                setStatusSafe({
                  phase: 'ready',
                  videoId: data.videoId,
                  meta: { ...data.meta, integrity: data.integrity },
                  receivedBytes: data.totalBytes,
                  totalBytes: data.totalBytes,
                });
              } else {
                setStatusSafe({ phase: 'idle' });
              }
              return;
            }

            if (isPreview) {
              // A retried / re-offered preview supersedes a URL already bound
              // from the previous preview transfer.
              stopKeptPreview(data.videoId, true);
            }
            const key = partialKey(purpose, rendition, data.videoId);
            const partial = partialsRef.current.get(key);
            const canResume =
              !!partial &&
              partial.videoId === data.videoId &&
              partial.totalBytes === data.totalBytes;
            const chunks = canResume ? partial!.chunks : [];
            const receivedBytes = canResume ? partial!.receivedBytes : 0;

            // Replace any earlier transfer of the same rendition/purpose.
            for (const prior of [...incomingRef.current.values()]) {
              if (prior.key === key) {
                cancelIncoming(prior, 'queue-changed', true);
              }
            }

            const incoming: IncomingTransfer = {
              key,
              peerId,
              transferId: data.transferId,
              videoId: data.videoId,
              meta: data.meta,
              integrity: data.integrity,
              totalBytes: data.totalBytes,
              chunks,
              receivedBytes,
              cancelled: false,
              purpose,
              rendition,
              previewFirst,
              finished: false,
              streaming: null,
              streamingAnnounced: false,
              streamingReady: false,
            };
            const hasActivePreview =
              keptPreviewRef.current.has(data.videoId) ||
              [...incomingRef.current.values()].some(
                (entry) =>
                  entry.videoId === data.videoId &&
                  entry.rendition === 'preview' &&
                  !entry.cancelled &&
                  entry.streaming !== null
              );
            // A full offer only defers to a preview that is actually streaming
            // (or already kept for playback). When the preview was skipped
            // because MSE/WebM is unsupported, or failed/cancelled, its offer
            // may still be registered while its bytes arrive; stream the full
            // file instead of waiting for every byte.
            const canStream =
              !isPrefetch &&
              (!canResume || receivedBytes === 0) &&
              isStreamingSupported(data.meta.mimeType) &&
              (isPreview || !hasActivePreview);
            incomingRef.current.set(data.transferId, incoming);
            if (canStream) {
              let receiver: MediaStreamReceiver | null = null;
              receiver = createMediaStreamReceiver({
                mimeType: data.meta.mimeType,
                onReady: () => {
                  // Ignore a late sourceopen after cancel/replacement.
                  if (
                    incomingRef.current.get(data.transferId) !== incoming ||
                    incoming.cancelled ||
                    !incoming.streaming
                  ) {
                    return;
                  }
                  // The URL itself was handed over on the first chunk: a real
                  // MediaSource only fires sourceopen after the URL has been
                  // attached to an HTMLMediaElement.
                  incoming.streamingReady = true;
                  if (isPreview) {
                    setPreviewStatusSafe({
                      phase: 'streaming',
                      videoId: incoming.videoId,
                      meta: incoming.meta,
                      receivedBytes: incoming.receivedBytes,
                      totalBytes: incoming.totalBytes,
                    });
                  } else {
                    setStatusSafe({
                      phase: 'streaming',
                      videoId: incoming.videoId,
                      meta: incoming.meta,
                      receivedBytes: incoming.receivedBytes,
                      totalBytes: incoming.totalBytes,
                    });
                  }
                },
                onError: () => {
                  // The receiver has already aborted + revoked its URL.
                  if (receiver) streamingReceiversRef.current.delete(receiver);
                  incoming.streaming = null;
                  const wasAnnounced = incoming.streamingAnnounced;
                  incoming.streamingAnnounced = false;
                  incoming.streamingReady = false;
                  if (wasAnnounced) {
                    optsRef.current.onStreamingEnded?.(incoming.videoId);
                  }
                  if (
                    incomingRef.current.get(data.transferId) === incoming &&
                    statusRef.current.phase === 'streaming' &&
                    statusRef.current.videoId === incoming.videoId &&
                    !isPreview
                  ) {
                    setStatusSafe({
                      phase: 'transferring',
                      videoId: incoming.videoId,
                      meta: incoming.meta,
                      receivedBytes: incoming.receivedBytes,
                      totalBytes: incoming.totalBytes,
                    });
                  }
                },
              });
              if (receiver) {
                incoming.streaming = receiver;
                streamingReceiversRef.current.add(receiver);
              }
            }
            partialsRef.current.delete(key);
            const progress =
              canResume && receivedBytes > 0
                ? ({
                    phase: 'transferring',
                    videoId: data.videoId,
                    meta: data.meta,
                    receivedBytes,
                    totalBytes: data.totalBytes,
                  } satisfies FileTransferStatus)
                : ({
                    phase: 'offering',
                    videoId: data.videoId,
                    meta: data.meta,
                  } satisfies FileTransferStatus);
            if (isPrefetch) setPrefetchStatusSafe(progress);
            else if (isPreview) setPreviewStatusSafe(progress);
            else setStatusSafe(progress);
            sendControl(peerId, {
              type: 'FILE_ACCEPT',
              transferId: data.transferId,
              offset: receivedBytes,
            });
            if (canResume) {
              const transferred = statusFromOffer(
                data.videoId,
                data.meta,
                'transferring',
                receivedBytes
              );
              if (isPrefetch) setPrefetchStatusSafe(transferred);
              else if (isPreview) setPreviewStatusSafe(transferred);
              else setStatusSafe(transferred);
            }
            break;
          }
          case 'FILE_CANCEL': {
            const incoming = incomingRef.current.get(data.transferId);
            if (!incoming || incoming.peerId !== peerId) break;
            cancelIncoming(incoming, data.reason, false);
            break;
          }
          case 'FILE_END': {
            const incoming = incomingRef.current.get(data.transferId);
            if (!incoming || incoming.peerId !== peerId) break;
            if (incoming.finished) break;
            // Keep the entry registered until verification finishes so a late
            // MediaSource `sourceopen` can still hand its URL to the player.
            incoming.finished = true;
            const done = incoming;
            const isPrefetch = done.purpose === 'prefetch';
            const isPreview = done.rendition === 'preview';
            const verifying: FileTransferStatus = {
              phase: 'verifying',
              videoId: done.videoId,
              meta: done.meta,
              receivedBytes: done.receivedBytes,
              totalBytes: done.totalBytes,
            };
            if (isPrefetch) setPrefetchStatusSafe(verifying);
            else if (isPreview) setPreviewStatusSafe(verifying);
            else setStatusSafe(verifying);

            void (async () => {
              if (
                done.receivedBytes !== done.totalBytes ||
                done.chunks.length === 0
              ) {
                incomingRef.current.delete(done.transferId);
                stopStreaming(done, true);
                sendControl(peerId, {
                  type: 'FILE_CANCEL',
                  transferId: done.transferId,
                  reason: 'verification-failed',
                });
                const failed: FileTransferStatus = {
                  phase: 'error',
                  videoId: done.videoId,
                  meta: done.meta,
                  message: '受信したファイルのサイズが一致しません。',
                  retryable: true,
                };
                if (isPrefetch) setPrefetchStatusSafe(failed);
                else if (isPreview) setPreviewStatusSafe(failed);
                else setStatusSafe(failed);
                return;
              }
              // Drain the append queue before signalling EOS, then verify the
              // fully assembled Blob exactly as the non-streaming path does.
              if (done.streaming) {
                try {
                  await done.streaming.finish();
                } catch {
                  // The receiver's error path already fell back to Blob.
                }
              }
              if (done.cancelled) return;
              const blob = new Blob(done.chunks, {
                type: done.meta.mimeType || 'application/octet-stream',
              });
              const file = new File([blob], done.meta.fileName, {
                type: done.meta.mimeType,
                lastModified: Date.now(),
              });
              let integrityOk = false;
              try {
                integrityOk = await verifyLocalMediaIntegrity(
                  file,
                  done.integrity
                );
              } catch {
                integrityOk = false;
              }
              let durationOk = true;
              if (integrityOk && done.meta.durationSec > 0) {
                try {
                  const probed = await probeLocalMedia(file, { timeoutMs: 2000 });
                  if (probed.durationSec > 0) {
                    durationOk =
                      Math.abs(probed.durationSec - done.meta.durationSec) <=
                      LOCAL_DURATION_TOLERANCE_SEC;
                  }
                } catch {
                  // A browser that cannot re-probe the blob still has the
                  // size + sampled-hash match, so keep the transfer.
                }
              }
              if (done.cancelled) return;
              if (!integrityOk || !durationOk) {
                incomingRef.current.delete(done.transferId);
                stopStreaming(done, true);
                sendControl(peerId, {
                  type: 'FILE_CANCEL',
                  transferId: done.transferId,
                  reason: 'verification-failed',
                });
                const failed: FileTransferStatus = {
                  phase: 'error',
                  videoId: done.videoId,
                  meta: done.meta,
                  message: '受信したファイルをホストのファイルと照合できませんでした。',
                  retryable: true,
                };
                if (isPrefetch) setPrefetchStatusSafe(failed);
                else if (isPreview) setPreviewStatusSafe(failed);
                else setStatusSafe(failed);
                return;
              }

              if (isPreview) {
                // The preview URL is already playing. Keep its receiver alive
                // (and its MSE URL owned by this hook) until the full file
                // replaces it; only report "ready" for the preview stage.
                const receiver = done.streaming;
                done.streaming = null;
                done.streamingAnnounced = false;
                done.streamingReady = false;
                incomingRef.current.delete(done.transferId);
                if (receiver) {
                  keptPreviewRef.current.set(done.videoId, {
                    receiver,
                    ready: true,
                  });
                }
                removePartialsForVideo(partialsRef.current, done.videoId);
                setPreviewStatusSafe({
                  phase: 'ready',
                  videoId: done.videoId,
                  meta: { ...done.meta, integrity: done.integrity },
                  receivedBytes: done.receivedBytes,
                  totalBytes: done.totalBytes,
                });
                return;
              }

              // Full-quality stage: switch the player to the verified Blob URL
              // first; any MediaSource URL is released on the next task so the
              // element has a chance to load the replacement source and keep
              // its playback position (useLocalFilePlayer restores it).
              const receiver = done.streaming;
              done.streaming = null;
              incomingRef.current.delete(done.transferId);
              removePartialsForVideo(partialsRef.current, done.videoId);
              optsRef.current.onFileReceived(done.videoId, file, {
                ...done.meta,
                integrity: done.integrity,
              });
              if (receiver) {
                if (done.streamingAnnounced) {
                  optsRef.current.onStreamingEnded?.(done.videoId);
                }
                done.streamingAnnounced = false;
                done.streamingReady = false;
                setTimeout(() => {
                  removeReceiver(receiver);
                  receiver.abort();
                }, 0);
              }
              // A preview URL for this video is superseded by the full Blob.
              setTimeout(() => stopKeptPreview(done.videoId, true), 0);
              const ready: FileTransferStatus = {
                phase: 'ready',
                videoId: done.videoId,
                meta: { ...done.meta, integrity: done.integrity },
                receivedBytes: done.receivedBytes,
                totalBytes: done.totalBytes,
              };
              if (isPrefetch) setPrefetchStatusSafe(ready);
              else setStatusSafe(ready);
            })();
            break;
          }
          default:
            break;
        }
        return;
      }

      // Binary frames are chunks. Only a guest assembling an accepted offer
      // may append them.
      if (currentOpts.isHost) return;
      const frame = decodeChunkFrame(data);
      if (!frame) return;
      const incoming = incomingRef.current.get(frame.transferId);
      if (!incoming || incoming.peerId !== peerId || incoming.finished) return;
      if (frame.offset !== incoming.receivedBytes) {
        // Reliable+ordered makes a gap a protocol error; a duplicate (offset
        // already appended) is harmless.
        if (frame.offset < incoming.receivedBytes) return;
        incoming.cancelled = true;
        incomingRef.current.delete(incoming.transferId);
        stopStreaming(incoming, true);
        const message = '受信データの順序が不正です。';
        const failed: FileTransferStatus = {
          phase: 'error',
          videoId: incoming.videoId,
          meta: incoming.meta,
          message,
          retryable: true,
        };
        if (incoming.purpose === 'prefetch') setPrefetchStatusSafe(failed);
        else if (incoming.rendition === 'preview') setPreviewStatusSafe(failed);
        else setStatusSafe(failed);
        return;
      }
      // Copy: PeerJS may reuse its receive buffer.
      incoming.chunks.push(frame.payload);
      incoming.receivedBytes += frame.payload.byteLength;
      // MSE copies the bytes on appendBuffer; keeping the chunk for the final
      // Blob verification doubles the buffered memory by design.
      const streaming = incoming.streaming;
      if (streaming) {
        if (!incoming.streamingAnnounced) {
          // Attach the MediaSource URL on the first chunk. Waiting for
          // sourceopen here would deadlock: browsers only fire it once the
          // URL has been assigned to a media element.
          incoming.streamingAnnounced = true;
          optsRef.current.onStreamingReady?.(
            incoming.videoId,
            streaming.url,
            incoming.meta
          );
        }
        try {
          streaming.append(frame.payload);
        } catch {
          // A synchronous append failure is handled by the receiver's error
          // callback; the transfer itself continues.
        }
      }
      const now = Date.now();
      const lastProgress = progressAtRef.current.get(frame.transferId) ?? 0;
      if (
        now - lastProgress > 200 ||
        incoming.receivedBytes >= incoming.totalBytes
      ) {
        progressAtRef.current.set(frame.transferId, now);
        const next: FileTransferStatus = {
          phase: incoming.streamingReady ? 'streaming' : 'transferring',
          videoId: incoming.videoId,
          meta: incoming.meta,
          receivedBytes: incoming.receivedBytes,
          totalBytes: incoming.totalBytes,
        };
        if (incoming.purpose === 'prefetch') setPrefetchStatusSafe(next);
        else if (incoming.rendition === 'preview') setPreviewStatusSafe(next);
        else setStatusSafe(next);
      }
    },
    [
      cancelIncoming,
      offerToPeer,
      removeReceiver,
      sendControl,
      setPrefetchStatusSafe,
      setPreviewStatusSafe,
      setStatusSafe,
      startSending,
      stopKeptPreview,
      stopStreaming,
    ]
  );

  // Subscribe to the dedicated channel once; the handler lives in a ref so the
  // subscription does not churn on renders.
  const handlerRef = useRef(handleIncomingData);
  handlerRef.current = handleIncomingData;

  useEffect(() => {
    if (!enabled || !channel) return;
    return channel.subscribe((event: TransportFileChannelEvent) => {
      if (event.kind === 'data') {
        handlerRef.current(event.peerId, event.data);
        return;
      }
      if (event.kind === 'open') {
        if (optsRef.current.isHost) {
          const ch = optsRef.current.channel;
          if (!ch) return;
          for (const entry of outgoingRef.current.values()) {
            if (entry.peerId !== event.peerId || entry.offered || entry.cancelled) {
              continue;
            }
            entry.offered = ch.send(event.peerId, {
              type: 'FILE_OFFER',
              transferId: entry.transferId,
              videoId: entry.videoId,
              meta: entry.meta,
              totalBytes: entry.file.size,
              integrity: entry.integrity,
              purpose: entry.purpose,
              rendition: entry.rendition,
              previewFirst: entry.previewFirst,
            } satisfies FileControlMessage);
          }
          // The close handler discards this peer's outgoing entries, so a
          // reconnect leaves nothing for the loop above to re-offer. Retry the
          // reconcile for the current queue item(s); offerToPeer deduplicates
          // by transfer key, so another open sends nothing.
          setChannelEpoch((epoch) => epoch + 1);
        } else {
          const request = pendingRequestRef.current;
          if (request) {
            pendingRequestRef.current = null;
            sendControl(event.peerId, {
              type: 'FILE_REQUEST',
              videoId: request,
            });
          }
        }
        return;
      }
      if (event.kind === 'close') {
        for (const incoming of [...incomingRef.current.values()]) {
          if (incoming.peerId !== event.peerId) continue;
          // Keep the chunks so a re-offer can resume from this offset.
          storePartialTransfer(
            partialsRef.current,
            incoming.key,
            {
              videoId: incoming.videoId,
              totalBytes: incoming.totalBytes,
              chunks: incoming.chunks,
              receivedBytes: incoming.receivedBytes,
            },
            [
              optsRef.current.activeVideoId,
              optsRef.current.prefetchVideoId,
              ...(optsRef.current.queuedVideoIds ?? []),
            ]
          );
          cancelIncoming(incoming, 'host-disconnected', false);
        }
        for (const [videoId, kept] of [...keptPreviewRef.current.entries()]) {
          keptPreviewRef.current.delete(videoId);
          removeReceiver(kept.receiver);
          const wasReady = kept.ready;
          kept.receiver.abort();
          if (wasReady) optsRef.current.onStreamingEnded?.(videoId);
        }
        for (const entry of [...outgoingRef.current.values()]) {
          if (entry.peerId !== event.peerId) continue;
          entry.cancelled = true;
          outgoingRef.current.delete(entry.key);
        }
      }
    });
  }, [channel, enabled, cancelIncoming, removeReceiver, sendControl]);

  // Host: a queue change invalidates the guest's explicit cancellation, so
  // the next channel open may auto-offer again.
  const queuedKey = (queuedLocals ?? [])
    .map((local) => local.videoId)
    .join(',');
  const previousQueueRef = useRef<{
    currentVideoId?: string;
    currentFile?: File;
    prefetchVideoId?: string;
    prefetchFile?: File;
    queuedKey?: string;
  } | null>(null);
  useEffect(() => {
    const previous = previousQueueRef.current;
    if (
      previous &&
      (previous.currentVideoId !== currentLocal?.videoId ||
        previous.currentFile !== currentLocal?.file ||
        previous.prefetchVideoId !== prefetchLocal?.videoId ||
        previous.prefetchFile !== prefetchLocal?.file ||
        previous.queuedKey !== queuedKey)
    ) {
      suppressedOffersRef.current.clear();
    }
    previousQueueRef.current = {
      currentVideoId: currentLocal?.videoId,
      currentFile: currentLocal?.file,
      prefetchVideoId: prefetchLocal?.videoId,
      prefetchFile: prefetchLocal?.file,
      queuedKey,
    };
  }, [
    currentLocal?.videoId,
    currentLocal?.file,
    prefetchLocal?.videoId,
    prefetchLocal?.file,
    queuedKey,
  ]);

  // Host: reconcile every desired transfer job. A queue change cancels any
  // in-flight distribution immediately, including a stale prefetch.
  useEffect(() => {
    if (!enabled || !isHost || !channel) return;
    let cancelled = false;
    const current = optsRef.current.currentLocal;
    const background = backgroundLocals(optsRef.current);
    const limit = optsRef.current.maxBytes ?? getMaxTransferBytes();
    const isTooLarge = (local: CurrentLocalFile | null) =>
      !!local &&
      (local.file.size > limit || local.meta.sizeBytes > limit);
    const isSuppressed = (peerId: string, videoId: string) =>
      suppressedOffersRef.current.has(`${peerId}:${videoId}`);
    for (const entry of [...outgoingRef.current.values()]) {
      const wanted =
        (entry.purpose === 'playback' &&
          !!current &&
          !isTooLarge(current) &&
          entry.videoId === current.videoId) ||
        (entry.purpose === 'prefetch' &&
          background.some(
            (queued) =>
              !isTooLarge(queued) && entry.videoId === queued.videoId
          ));
      if (
        entry.file.size > limit ||
        entry.meta.sizeBytes > limit
      ) {
        cancelOutgoingEntry(entry, 'too-large');
      } else if (!wanted) {
        cancelOutgoingEntry(entry, 'queue-changed');
      }
    }

    // Background distribution of every queued item is offered first and
    // paced; playback transfers to the same peer take priority when sending.
    for (const queued of background) {
      if (isTooLarge(queued)) continue;
      for (const peerId of peers) {
        if (peerId === myId) continue;
        if (isSuppressed(peerId, queued.videoId)) continue;
        void offerToPeer(peerId, queued, {
          purpose: 'prefetch',
          rendition: 'full',
        });
      }
    }

    if (current && !isTooLarge(current)) {
      void (async () => {
        let preview: PreviewRendition | null = null;
        try {
          preview = await getPreviewFor(current);
        } catch {
          preview = null;
        }
        if (cancelled) return;
        const latest = optsRef.current.currentLocal;
        if (!latest || latest.videoId !== current.videoId || latest.file !== current.file) {
          return;
        }
        if (preview) {
          const previewLocal: CurrentLocalFile = {
            videoId: current.videoId,
            file: preview.file,
            meta: preview.meta,
          };
          for (const peerId of peers) {
            if (peerId === myId) continue;
            if (isSuppressed(peerId, current.videoId)) continue;
            void offerToPeer(peerId, previewLocal, {
              purpose: 'playback',
              rendition: 'preview',
            });
          }
          for (const peerId of peers) {
            if (peerId === myId) continue;
            if (isSuppressed(peerId, current.videoId)) continue;
            void offerToPeer(peerId, current, {
              purpose: 'playback',
              rendition: 'full',
              previewFirst: true,
            });
          }
        } else {
          for (const peerId of peers) {
            if (peerId === myId) continue;
            if (isSuppressed(peerId, current.videoId)) continue;
            void offerToPeer(peerId, current, {
              purpose: 'playback',
              rendition: 'full',
              previewFirst: false,
            });
          }
        }
      })();
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    isHost,
    channel,
    channelEpoch,
    currentLocal?.videoId,
    currentLocal?.file,
    currentLocal?.meta,
    prefetchLocal?.videoId,
    prefetchLocal?.file,
    prefetchLocal?.meta,
    queuedLocals,
    peersKey,
    myId,
    maxBytes,
    cancelOutgoingEntry,
    getPreviewFor,
    offerToPeer,
  ]);

  // Guest: a queue/prefetch change cancels the now-useless transfers. A
  // completed preview URL for a different item is released too.
  useEffect(() => {
    if (isHost) return;
    for (const incoming of [...incomingRef.current.values()]) {
      if (incoming.purpose === 'prefetch') {
        if (!backgroundVideoIds(optsRef.current).has(incoming.videoId)) {
          cancelIncoming(incoming, 'queue-changed', true);
        }
        continue;
      }
      if (activeVideoId !== incoming.videoId) {
        cancelIncoming(incoming, 'queue-changed', true);
      }
    }
    for (const videoId of [...keptPreviewRef.current.keys()]) {
      if (videoId !== activeVideoId) {
        stopKeptPreview(videoId, true);
      }
    }
  }, [
    activeVideoId,
    prefetchVideoId,
    queuedVideoIds,
    cancelIncoming,
    isHost,
    stopKeptPreview,
  ]);

  // Guest: the prefetched item promotes to the current item. Its file is
  // already verified and bound, so reflect that immediately instead of waiting
  // for another offer/transfer.
  useEffect(() => {
    if (isHost || !activeVideoId) return;
    const prefetched = prefetchStatusRef.current;
    if (prefetched.phase === 'ready' && prefetched.videoId === activeVideoId) {
      setStatusSafe(prefetched);
      setPrefetchStatusSafe({ phase: 'idle' });
    }
  }, [activeVideoId, isHost, setPrefetchStatusSafe, setStatusSafe]);

  // Guest: the host leaving cancels the receive even if the DataChannel close
  // event is delayed (or never arrives).
  const wasAliveRef = useRef(connectionAlive);
  useEffect(() => {
    const wasAlive = wasAliveRef.current;
    wasAliveRef.current = connectionAlive;
    if (isHost) return;
    if (wasAlive && !connectionAlive) {
      for (const incoming of [...incomingRef.current.values()]) {
        cancelIncoming(incoming, 'host-disconnected', false);
      }
      for (const videoId of [...keptPreviewRef.current.keys()]) {
        stopKeptPreview(videoId, true);
      }
    }
  }, [connectionAlive, cancelIncoming, isHost, stopKeptPreview]);

  // Unmount / disable: abandon everything in flight.
  useEffect(() => {
    if (enabled) return;
    for (const incoming of [...incomingRef.current.values()]) {
      cancelIncoming(incoming, 'host-disconnected', true);
    }
    for (const videoId of [...keptPreviewRef.current.keys()]) {
      stopKeptPreview(videoId, true);
    }
    for (const entry of [...outgoingRef.current.values()]) {
      cancelOutgoingEntry(entry, 'host-disconnected');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  useEffect(
    () => () => {
      for (const entry of [...outgoingRef.current.values()]) {
        cancelOutgoingEntry(entry, 'host-disconnected');
      }
      for (const receiver of [...streamingReceiversRef.current]) {
        receiver.abort();
      }
      streamingReceiversRef.current.clear();
      keptPreviewRef.current.clear();
      incomingRef.current.clear();
      partialsRef.current.clear();
    },
    // Only on unmount; cancelOutgoingEntry is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const retry = useCallback(() => {
    if (isHost) return;
    // A retry always starts from a fresh offer; never keep a stale receiver.
    for (const incoming of [...incomingRef.current.values()]) {
      if (incoming.purpose === 'playback') {
        cancelIncoming(incoming, 'user', false);
      }
    }
    stopKeptPreview(activeVideoId ?? '', true);
    const current = statusRef.current;
    if (current.phase === 'idle') return;
    const videoId = current.videoId;
    const peerId = lastPeerRef.current ?? hostPeerId;
    if (!peerId || !channel) return;
    // An explicit retry is a new offer, so a cancelled one may be accepted.
    cancelledOffersRef.current.delete(videoId);
    setStatusSafe({
      phase: 'offering',
      videoId,
      meta: current.meta,
    });
    if (!sendControl(peerId, { type: 'FILE_REQUEST', videoId })) {
      pendingRequestRef.current = videoId;
      channel.open(peerId);
    }
  }, [
    activeVideoId,
    cancelIncoming,
    channel,
    hostPeerId,
    isHost,
    sendControl,
    setStatusSafe,
    stopKeptPreview,
  ]);

  const cancel = useCallback(() => {
    if (isHost) return;
    let hasPlaybackIncoming = false;
    for (const incoming of [...incomingRef.current.values()]) {
      if (incoming.purpose === 'playback') {
        hasPlaybackIncoming = true;
        cancelIncoming(incoming, 'user', true);
      }
    }
    if (!hasPlaybackIncoming) {
      // A retry waiting for FILE_OFFER has no IncomingTransfer yet (#167).
      pendingRequestRef.current = null;
      const current = statusRef.current;
      if (current.phase === 'offering') {
        cancelledOffersRef.current.add(current.videoId);
        setStatusSafe({
          phase: 'cancelled',
          videoId: current.videoId,
          meta: current.meta,
          reason: 'user',
        });
      }
    }
    if (activeVideoId) stopKeptPreview(activeVideoId, true);
  }, [activeVideoId, cancelIncoming, isHost, setStatusSafe, stopKeptPreview]);

  const dismiss = useCallback(() => {
    if (isHost) return;
    const hasActivePlayback = [...incomingRef.current.values()].some(
      (incoming) => incoming.purpose === 'playback'
    );
    if (hasActivePlayback) {
      cancel();
      return;
    }
    const current = statusRef.current;
    // Only a terminal transfer is dismissed here. An idle / in-flight status
    // is left alone so a stray click cannot stop progress.
    if (current.phase === 'error' || current.phase === 'cancelled') {
      cancelledOffersRef.current.clear();
      setStatusSafe({ phase: 'idle' });
    }
  }, [cancel, isHost, setStatusSafe]);

  return {
    status,
    previewStatus,
    prefetchStatus,
    retry,
    cancel,
    dismiss,
  };
}
