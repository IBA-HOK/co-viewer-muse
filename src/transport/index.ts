/**
 * Transport abstraction entry point.
 *
 * PeerJS is the only transport: a star topology where guests connect to the
 * host, which relays sync messages and distributes local files over a
 * dedicated binary DataConnection.
 */

export type {
  Transport,
  TransportOptions,
  TransportMediaCall,
  TransportFileChannel,
  TransportFileChannelEvent,
} from './types';

// PeerJS factory — currently just a re-export of the existing hook.
// Keeps `peerjs` imports confined to src/hooks/usePeer.ts.
export { usePeer as createPeerTransport } from '../hooks/usePeer';
