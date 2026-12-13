import type { SyncMessage } from '../types';

/**
 * Minimal media-call handle for transport-agnostic voice.
 * Mirrors the PeerJS MediaConnection surface used by useVoiceChat
 * without importing `peerjs` directly — peerjs stays isolated to usePeer.ts.
 */
export interface TransportMediaCall {
  readonly peer: string;
  answer(stream?: MediaStream): void;
  close(): void;
  on(event: string, callback: (...args: unknown[]) => void): void;
  off?(event: string, callback: (...args: unknown[]) => void): void;
}

/** Events delivered by the dedicated file DataChannel (never the sync channel). */
export type TransportFileChannelEvent =
  | { kind: 'open'; peerId: string }
  | { kind: 'close'; peerId: string }
  | { kind: 'data'; peerId: string; data: unknown };

/**
 * Binary-capable side channel. PeerJS implements it with a dedicated
 * DataConnection label, separate from the sync channel.
 */
export interface TransportFileChannel {
  /** Open (or reuse) the file channel to `peerId`. */
  open(peerId: string): void;
  /** Queue one control object / binary chunk; false when the channel is closed. */
  send(peerId: string, data: unknown): boolean;
  close(peerId: string): void;
  isOpen(peerId: string): boolean;
  /** RTCDataChannel.bufferedAmount (0 when unavailable). */
  bufferedAmount(peerId: string): number;
  subscribe(callback: (event: TransportFileChannelEvent) => void): () => void;
}

/**
 * TransportOptions mirrors UsePeerOptions (src/hooks/usePeer.ts:6-15)
 * but remains transport-agnostic. No peerjs types leak here.
 */
export interface TransportOptions {
  roomIdFromUrl: string | null;
  displayName: string;
  /** When false (default true), the transport must not open a connection. */
  enabled?: boolean;
  onMessage: (msg: SyncMessage, fromPeerId: string) => void;
  onGuestConnected: (peerId: string, name: string) => void;
  onGuestDisconnected: (peerId: string) => void;
  onHostDisconnected: () => void;
  onConnected: (isHost: boolean) => void;
  onCall?: (call: TransportMediaCall) => void;
}

/**
 * Transport mirrors UsePeerResult (src/hooks/usePeer.ts:17-27) and
 * PlayerController pattern (src/types/index.ts:99-111): a uniform
 * control surface consumed via DI (App.tsx:82-107). Only broadcast/sendTo
 * are required by useRoomSync — voice (`callPeer`/`onCall`) and
 * lifecycle (`dispose`/`pendingQueue`) are optional for future transports.
 */
export interface Transport {
  readonly isHost: boolean;
  readonly myId: string | null;
  readonly roomId: string | null;
  readonly connected: boolean;
  broadcast(msg: SyncMessage): void;
  sendTo(peerId: string, msg: SyncMessage): void;
  callPeer?(peerId: string, stream: MediaStream): TransportMediaCall | null;
  onCall?(cb: (call: TransportMediaCall) => void): void;
  /** Binary side channel for local-file distribution. */
  fileChannel?: TransportFileChannel;
  reconnect(): void;
  dispose?: () => void;
  pendingQueue?: readonly SyncMessage[];
}
