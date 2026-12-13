import { useCallback, useEffect, useRef, useState } from 'react';
import mqtt, { type MqttClient } from 'mqtt';
import {
  MAX_SYNC_DISPLAY_NAME_LENGTH,
  MAX_SYNC_PEER_ID_LENGTH,
  isValidSyncMessage,
  type SyncMessage,
} from '../types';
import type { Transport, TransportOptions } from './types';
import { getMqttBrokerUrl } from './types';

function genId(): string {
  return `co-viewer-${Math.random().toString(36).slice(2, 8)}-${Date.now()}`;
}

export function topicSegment(value: string): string {
  return encodeURIComponent(value);
}

function syncTopic(roomId: string): string {
  return `co-viewer/${topicSegment(roomId)}/sync`;
}

function stateTopic(roomId: string): string {
  return `co-viewer/${topicSegment(roomId)}/state`;
}

function presenceTopic(roomId: string): string {
  return `co-viewer/${topicSegment(roomId)}/presence`;
}

function dmTopic(roomId: string, peerId: string): string {
  return `co-viewer/${topicSegment(roomId)}/dm/${topicSegment(peerId)}`;
}

function resolvePublishTarget(
  msg: SyncMessage,
  roomId: string,
  isHost: boolean
): { topic: string; qos: 0 | 1; retain: boolean } {
  if (msg.type === 'STATE_SNAPSHOT' || msg.type === 'QUEUE_UPDATE') {
    // Only the host may write the retained room state. A guest sends queue /
    // state changes to the host as a command DM (the guest's roomId is the
    // host id) so it never overwrites the authoritative retained state.
    if (!isHost) {
      return { topic: dmTopic(roomId, roomId), qos: 1, retain: false };
    }
    return { topic: stateTopic(roomId), qos: 1, retain: true };
  }
  const qos: 0 | 1 = msg.type === 'SYNC_PING' ? 0 : 1;
  return { topic: syncTopic(roomId), qos, retain: false };
}

interface PresenceMessage {
  peerId: string;
  name?: string;
  online: boolean;
}

function isPresenceMessage(value: unknown): value is PresenceMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { peerId?: unknown; name?: unknown; online?: unknown };
  return (
    typeof candidate.peerId === 'string' &&
    candidate.peerId.trim().length > 0 &&
    candidate.peerId.length <= MAX_SYNC_PEER_ID_LENGTH &&
    (candidate.name === undefined ||
      (typeof candidate.name === 'string' &&
        candidate.name.length <= MAX_SYNC_DISPLAY_NAME_LENGTH)) &&
    typeof candidate.online === 'boolean'
  );
}

/**
 * MQTT WSS transport adapter.
 * Mirrors usePeer surface; sync travels over mqtt.js, voice stays PeerJS (no-op here).
 */
export function useMqttTransport(opts: TransportOptions): Transport {
  const enabled = opts.enabled ?? true;
  const roomIdFromUrlRef = useRef(opts.roomIdFromUrl);
  const cbRef = useRef(opts);
  cbRef.current = opts;

  const [myId] = useState<string>(() => genId());
  const [isHost] = useState<boolean>(() => !roomIdFromUrlRef.current);
  const [roomId] = useState<string | null>(() =>
    roomIdFromUrlRef.current ? roomIdFromUrlRef.current : myId
  );
  const [connected, setConnected] = useState(false);

  const clientRef = useRef<MqttClient | null>(null);
  const enabledRef = useRef(enabled);
  const myIdRef = useRef(myId);
  const roomIdRef = useRef<string | null>(roomId);
  const isHostRef = useRef(isHost);
  // Set when a guest observes the host's offline presence, so the following
  // online presence (host recovery, still with the same room id) triggers a
  // fresh REQUEST_STATE instead of being ignored.
  const hostWasOfflineRef = useRef(false);
  // Set once the guest has observed the host's online presence during the
  // current broker connection, so the first online presence can prompt the
  // guest to re-announce itself (initial connect and host recovery).
  const hostOnlineSeenRef = useRef(false);

  enabledRef.current = enabled;
  myIdRef.current = myId;
  roomIdRef.current = roomId;
  isHostRef.current = isHost;

  const publishJson = useCallback(
    (topic: string, msg: SyncMessage, qos: 0 | 1, retain: boolean) => {
      if (!enabledRef.current) return;
      const client = clientRef.current;
      if (!client) return;
      try {
        const payload = JSON.stringify(msg);
        client.publish(topic, payload, { qos, retain });
      } catch {
        console.warn('[mqtt] JSON stringify failed');
      }
    },
    []
  );

  const broadcast = useCallback(
    (msg: SyncMessage) => {
      if (!enabledRef.current) return;
      const rid = roomIdRef.current;
      if (!rid) return;
      const { topic, qos, retain } = resolvePublishTarget(msg, rid, isHostRef.current);
      publishJson(topic, msg, qos, retain);
    },
    [publishJson]
  );

  const sendTo = useCallback(
    (peerId: string, msg: SyncMessage) => {
      if (!enabledRef.current) return;
      const rid = roomIdRef.current;
      if (!rid) return;
      const topic = dmTopic(rid, peerId);
      try {
        const payload = JSON.stringify(msg);
        clientRef.current?.publish(topic, payload, { qos: 1, retain: false });
      } catch {
        console.warn('[mqtt] JSON stringify failed');
      }
    },
    []
  );

  const reconnect = useCallback(() => {
    if (!enabledRef.current) return;
    const client = clientRef.current;
    if (client) {
      try {
        client.reconnect();
      } catch {
        /* noop */
      }
    }
  }, []);

  const callPeer = useCallback(() => null, []) as unknown as NonNullable<Transport['callPeer']>;

  const onCall = useCallback(() => {}, []) as unknown as NonNullable<Transport['onCall']>;

  useEffect(() => {
    if (!enabled) {
      setConnected(false);
      return;
    }
    const rid = roomIdRef.current;
    if (!rid) return;
    const brokerUrl = getMqttBrokerUrl();
    const willPayload = JSON.stringify({
      peerId: myIdRef.current,
      online: false,
    });

    const client = mqtt.connect(brokerUrl, {
      clientId: myIdRef.current,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 1000,
      connectTimeout: 10_000,
      protocolVersion: 5,
      will: {
        topic: presenceTopic(rid),
        payload: willPayload,
        qos: 1,
        retain: false,
      },
    });
    clientRef.current = client;

    const publishPresence = (online: boolean) => {
      try {
        const payload = JSON.stringify({
          peerId: myIdRef.current,
          ...(online ? { name: cbRef.current.displayName } : {}),
          online,
        });
        client.publish(presenceTopic(rid), payload, { qos: 1, retain: false });
      } catch {
        /* noop */
      }
    };

    const handleConnect = () => {
      setConnected(true);
      try {
        client.subscribe(syncTopic(rid), { qos: 1 });
        client.subscribe(stateTopic(rid), { qos: 1 });
        client.subscribe(presenceTopic(rid), { qos: 1 });
        client.subscribe(dmTopic(rid, myIdRef.current), { qos: 1 });
      } catch {
        /* noop */
      }
      hostOnlineSeenRef.current = false;
      cbRef.current.onConnected(isHostRef.current);
      publishPresence(true);
    };

    const handlePresence = (parsed: unknown) => {
      if (!isPresenceMessage(parsed)) return;
      if (parsed.peerId === myIdRef.current) return;

      if (isHostRef.current) {
        if (parsed.online) {
          cbRef.current.onGuestConnected(parsed.peerId, parsed.name ?? 'Guest');
        } else {
          cbRef.current.onGuestDisconnected(parsed.peerId);
        }
        return;
      }

      // Guests rely on the host's PARTICIPANTS updates for other guests; only
      // the host going offline (or its clean shutdown) matters here.
      if (parsed.peerId !== roomIdRef.current) return;
      if (!parsed.online) {
        hostOnlineSeenRef.current = false;
        hostWasOfflineRef.current = true;
        cbRef.current.onHostDisconnected();
        return;
      }

      const firstOnlineSinceConnect = !hostOnlineSeenRef.current;
      hostOnlineSeenRef.current = true;
      if (firstOnlineSinceConnect) {
        // The host may have connected after the guest's initial presence was
        // published, so re-announce the guest to make it visible to the host.
        publishPresence(true);
      }
      if (hostWasOfflineRef.current) {
        // The host reconnected while this guest stayed connected: ask it to
        // replay the room state so the trimmed participant list and cleared
        // VC/drive state are restored.
        hostWasOfflineRef.current = false;
        cbRef.current.onConnected(false);
      }
    };

    const handleMessage = (topic: string, payload: Uint8Array | Buffer) => {
      try {
        const raw = payload.toString();
        const parsed: unknown = JSON.parse(raw);
        if (topic === presenceTopic(rid)) {
          handlePresence(parsed);
          return;
        }
        if (!isValidSyncMessage(parsed)) return;
        if (parsed.senderId === myIdRef.current) return;
        cbRef.current.onMessage(parsed, parsed.senderId ?? 'unknown');
      } catch {
        console.warn('[mqtt] malformed message ignored');
      }
    };

    const handleClose = () => {
      setConnected(false);
      if (!isHostRef.current) {
        cbRef.current.onHostDisconnected();
      }
    };

    // React cleanups do not run when the tab is closed, reloaded, or navigated
    // away, so the retained state must be cleared from a pagehide handler.
    // bfcache transitions (persisted=true) keep the page alive; leave state so
    // it can be restored. QoS0 is best-effort: it is queued synchronously on
    // the WebSocket and we deliberately do not wait for an unload flush.
    const handlePageHide = (event: PageTransitionEvent) => {
      if (event.persisted === true) return;
      if (isHostRef.current) {
        try {
          client.publish(stateTopic(rid), '', { qos: 0, retain: true });
        } catch {
          /* noop */
        }
      }
      try {
        const payload = JSON.stringify({
          peerId: myIdRef.current,
          online: false,
        });
        client.publish(presenceTopic(rid), payload, { qos: 0, retain: false });
      } catch {
        /* noop */
      }
    };

    client.on('connect', handleConnect);
    client.on('message', handleMessage);
    client.on('close', handleClose);
    client.on('offline', handleClose);
    client.on('error', handleClose);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      try {
        client.removeListener('connect', handleConnect);
        client.removeListener('message', handleMessage);
        client.removeListener('close', handleClose);
        client.removeListener('offline', handleClose);
        client.removeListener('error', handleClose);
      } catch {
        /* noop */
      }
      try {
        publishPresence(false);
      } catch {
        /* noop */
      }
      // The host owns the retained room state. Clear it on every host-side
      // teardown (enabled=false, MQTT fallback, unmount) so the public broker
      // does not keep exposing the queue, media metadata, or file names.
      // Guests must never delete the host's state.
      const clearState = isHostRef.current;
      if (clearState) {
        try {
          client.publish(stateTopic(rid), '', { qos: 1, retain: true });
        } catch {
          /* noop */
        }
      }
      try {
        // Let mqtt.js flush queued QoS1 packets (presence offline and the
        // retained-state deletion) before closing. If the client is already
        // disconnected there is nothing to flush, so close immediately.
        client.end(clearState && client.connected === true ? false : true);
      } catch {
        /* noop */
      }
      clientRef.current = null;
      setConnected(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  return {
    isHost,
    myId,
    roomId,
    connected,
    topology: 'bus',
    broadcast,
    sendTo,
    callPeer,
    onCall,
    reconnect,
  };
}

export const createMqttTransport = useMqttTransport;
