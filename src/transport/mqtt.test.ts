import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// Mock mqtt.js — must be hoisted before imports
vi.mock('mqtt', () => ({
  default: {
    connect: vi.fn(() => ({
      on: vi.fn(),
      subscribe: vi.fn(),
      publish: vi.fn(),
      end: vi.fn(),
      removeListener: vi.fn(),
      reconnect: vi.fn(),
    })),
  },
}));

import mqtt from 'mqtt';
import { useMqttTransport } from './mqtt';
import { useRoomSync } from '../hooks/useRoomSync';
import type { QueueItem, SyncMessage } from '../types';
import { MAX_SYNC_DISPLAY_NAME_LENGTH, MAX_SYNC_PEER_ID_LENGTH } from '../types';

function getMockClient() {
  const connectMock = vi.mocked(mqtt.connect);
  const lastCall = connectMock.mock.results[connectMock.mock.results.length - 1];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return lastCall?.value as any;
}

function getOnHandler(client: { on: ReturnType<typeof vi.fn> }, event: string) {
  const calls = (client.on as ReturnType<typeof vi.fn>).mock.calls as [string, (...args: unknown[]) => void][];
  const entry = calls.find(([e]) => e === event);
  return entry?.[1] ?? null;
}

function dispatchPageHide(persisted: boolean) {
  const event = new Event('pagehide') as PageTransitionEvent;
  Object.defineProperty(event, 'persisted', { value: persisted });
  act(() => {
    window.dispatchEvent(event);
  });
}

describe('useMqttTransport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports the bus topology', () => {
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    expect(result.current.topology).toBe('bus');
  });

  it('does not connect or publish when disabled', () => {
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        enabled: false,
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    expect(mqtt.connect).not.toHaveBeenCalled();
    expect(result.current.connected).toBe(false);

    const msg: SyncMessage = {
      type: 'QUEUE_UPDATE',
      queue: [],
      currentId: null,
      currentTime: 0,
      senderId: result.current.myId as string,
    };

    act(() => {
      result.current.broadcast(msg);
      result.current.sendTo('peer-xyz', msg);
    });

    expect(mqtt.connect).not.toHaveBeenCalled();
    expect(result.current.connected).toBe(false);
  });

  it('stops publishing and disconnects when enabled turns false', () => {
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useMqttTransport({
          roomIdFromUrl: null,
          displayName: 'Host',
          enabled,
          onMessage: vi.fn(),
          onGuestConnected: vi.fn(),
          onGuestDisconnected: vi.fn(),
          onHostDisconnected: vi.fn(),
          onConnected: vi.fn(),
        }),
      { initialProps: { enabled: true } }
    );

    const client = getMockClient();
    rerender({ enabled: false });

    const presenceCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === `co-viewer/${result.current.roomId}/presence`
    );
    expect(presenceCalls).toHaveLength(1);
    const [, presencePayload] = presenceCalls[0] as [string, string];
    expect(JSON.parse(presencePayload)).toEqual({ peerId: result.current.myId, online: false });

    const stateCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === `co-viewer/${result.current.roomId}/state`
    );
    expect(stateCalls).toHaveLength(1);
    const [, statePayload, stateOpts] = stateCalls[0] as [
      string,
      string,
      { qos: number; retain: boolean },
    ];
    expect(statePayload).toBe('');
    expect(stateOpts).toMatchObject({ qos: 1, retain: true });
    const stateCallIndex = client.publish.mock.calls.indexOf(stateCalls[0]);
    expect(client.publish.mock.invocationCallOrder[stateCallIndex]).toBeLessThan(
      client.end.mock.invocationCallOrder[0]
    );
    expect(client.end).toHaveBeenCalledWith(true);

    client.publish.mockClear();

    const msg: SyncMessage = {
      type: 'PLAY',
      currentTime: 1,
      senderId: result.current.myId as string,
    };

    act(() => {
      result.current.broadcast(msg);
      result.current.sendTo('peer-xyz', msg);
    });

    expect(result.current.connected).toBe(false);
    expect(client.publish).not.toHaveBeenCalled();
  });

  it('broadcast QUEUE_UPDATE with qos1 retain true to state topic', () => {
    const onMessage = vi.fn();
    const onConnected = vi.fn();
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage,
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected,
      })
    );

    const roomId = result.current.roomId as string;
    expect(roomId).toBeTruthy();

    const client = getMockClient();
    expect(client).toBeDefined();

    const msg: SyncMessage = {
      type: 'QUEUE_UPDATE',
      queue: [],
      currentId: null,
      currentTime: 0,
      senderId: result.current.myId as string,
    };

    act(() => {
      result.current.broadcast(msg);
    });

    expect(client.publish).toHaveBeenCalledTimes(1);
    const [topic, payload, opts] = client.publish.mock.calls[0] as [string, string, { qos: number; retain: boolean }];
    expect(topic).toBe(`co-viewer/${roomId}/state`);
    expect(opts.qos).toBe(1);
    expect(opts.retain).toBe(true);
    expect(JSON.parse(payload as string).type).toBe('QUEUE_UPDATE');
  });

  it('guest broadcast QUEUE_UPDATE sends a qos1 retain-false command DM to the host', () => {
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room-123',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const roomId = result.current.roomId as string;
    expect(roomId).toBe('host-room-123');
    expect(result.current.isHost).toBe(false);

    const client = getMockClient();
    const msg: SyncMessage = {
      type: 'QUEUE_UPDATE',
      queue: [],
      currentId: null,
      currentTime: 0,
      senderId: result.current.myId as string,
    };

    act(() => {
      result.current.broadcast(msg);
    });

    expect(client.publish).toHaveBeenCalledTimes(1);
    const [topic, payload, opts] = client.publish.mock.calls[0] as [
      string,
      string,
      { qos: number; retain: boolean },
    ];
    expect(topic).toBe(`co-viewer/${roomId}/dm/${roomId}`);
    expect(topic).not.toBe(`co-viewer/${roomId}/state`);
    expect(opts).toEqual({ qos: 1, retain: false });
    expect(JSON.parse(payload).type).toBe('QUEUE_UPDATE');
  });

  it('broadcast SYNC_PING with qos0 retain false to sync topic', () => {
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'guest-room-123',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const roomId = result.current.roomId as string;
    expect(roomId).toBe('guest-room-123');

    const client = getMockClient();
    const msg: SyncMessage = {
      type: 'SYNC_PING',
      currentTime: 10,
      isPlaying: true,
      senderId: result.current.myId as string,
    };

    act(() => {
      result.current.broadcast(msg);
    });

    expect(client.publish).toHaveBeenCalledTimes(1);
    const [topic, , opts] = client.publish.mock.calls[0] as [string, string, { qos: number; retain: boolean }];
    expect(topic).toBe(`co-viewer/${roomId}/sync`);
    expect(opts.qos).toBe(0);
    expect(opts.retain).toBe(false);
  });

  it('sendTo publishes to dm topic with qos1 retain false', () => {
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const roomId = result.current.roomId as string;
    const client = getMockClient();
    const msg: SyncMessage = {
      type: 'PLAY',
      currentTime: 5,
      senderId: result.current.myId as string,
    };

    act(() => {
      result.current.sendTo('peer-xyz', msg);
    });

    expect(client.publish).toHaveBeenCalledTimes(1);
    const [topic, , opts] = client.publish.mock.calls[0] as [string, string, { qos: number; retain: boolean }];
    expect(topic).toBe(`co-viewer/${roomId}/dm/peer-xyz`);
    expect(opts.qos).toBe(1);
    expect(opts.retain).toBe(false);
  });

  it('malformed JSON message does not throw and does not call onMessage', () => {
    const onMessage = vi.fn();
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage,
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    expect(handler).not.toBeNull();

    expect(() => {
      // malformed JSON
      handler?.('co-viewer/room/sync', Buffer.from('not-json{{{'));
      // valid JSON but missing .type
      handler?.('co-viewer/room/sync', Buffer.from(JSON.stringify({ foo: 'bar' })));
      // valid SyncMessage but will be ignored if senderId equals myId is checked — we use different sender
      // ensure it still works for good message
    }).not.toThrow();

    expect(onMessage).not.toHaveBeenCalled();
  });

  it('does not forward JSON that has a known type but invalid required fields', () => {
    const onMessage = vi.fn();
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage,
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    expect(handler).not.toBeNull();

    act(() => {
      handler?.(
        'co-viewer/room/state',
        Buffer.from(JSON.stringify({ type: 'QUEUE_UPDATE', senderId: 'other-peer' }))
      );
      handler?.(
        'co-viewer/room/sync',
        Buffer.from(JSON.stringify({ type: 'PARTICIPANTS', senderId: 'other-peer' }))
      );
      handler?.(
        'co-viewer/room/sync',
        Buffer.from(
          JSON.stringify({
            type: 'CHAT_MESSAGE',
            peerId: 'other-peer',
            name: 'Other',
            text: 42,
            timestamp: 1,
            senderId: 'other-peer',
          })
        )
      );
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  it('valid JSON with type forwards to onMessage', () => {
    const onMessage = vi.fn();
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage,
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    expect(handler).not.toBeNull();

    const valid: SyncMessage = {
      type: 'PAUSE',
      currentTime: 12,
      senderId: 'other-peer',
    };

    act(() => {
      handler?.('co-viewer/room/sync', Buffer.from(JSON.stringify(valid)));
    });

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(valid, 'other-peer');
    void result;
  });

  it('ignores own senderId echo', () => {
    const onMessage = vi.fn();
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage,
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const myId = result.current.myId as string;
    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const echo: SyncMessage = { type: 'PLAY', currentTime: 0, senderId: myId };
    handler?.('co-viewer/room/sync', Buffer.from(JSON.stringify(echo)));
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('host handles online presence once with the peer name and ignores itself', () => {
    const onGuestConnected = vi.fn();
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected,
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const presenceTopic = `co-viewer/${result.current.roomId}/presence`;

    act(() => {
      handler?.(
        presenceTopic,
        Buffer.from(JSON.stringify({ peerId: 'guest-1', name: 'Alice', online: true }))
      );
      handler?.(
        presenceTopic,
        Buffer.from(
          JSON.stringify({ peerId: result.current.myId, name: 'Host', online: true })
        )
      );
    });

    expect(onGuestConnected).toHaveBeenCalledTimes(1);
    expect(onGuestConnected).toHaveBeenCalledWith('guest-1', 'Alice');
  });

  it('host falls back to Guest when online presence has no name', () => {
    const onGuestConnected = vi.fn();
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected,
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const presenceTopic = `co-viewer/${result.current.roomId}/presence`;

    act(() => {
      handler?.(presenceTopic, Buffer.from(JSON.stringify({ peerId: 'guest-1', online: true })));
    });

    expect(onGuestConnected).toHaveBeenCalledWith('guest-1', 'Guest');
  });

  it('host disconnects guests on offline presence, but guests ignore other guests', () => {
    const hostOnGuestDisconnected = vi.fn();
    const host = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: hostOnGuestDisconnected,
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const hostClient = getMockClient();
    const hostHandler = getOnHandler(hostClient, 'message');
    const hostRoomId = host.result.current.roomId as string;

    act(() => {
      hostHandler?.(
        `co-viewer/${hostRoomId}/presence`,
        Buffer.from(JSON.stringify({ peerId: 'guest-1', online: false }))
      );
    });

    expect(hostOnGuestDisconnected).toHaveBeenCalledTimes(1);
    expect(hostOnGuestDisconnected).toHaveBeenCalledWith('guest-1');

    host.unmount();

    const guestOnGuestDisconnected = vi.fn();
    const guestOnHostDisconnected = vi.fn();
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: guestOnGuestDisconnected,
        onHostDisconnected: guestOnHostDisconnected,
        onConnected: vi.fn(),
      })
    );

    const guestClient = getMockClient();
    const guestHandler = getOnHandler(guestClient, 'message');

    act(() => {
      guestHandler?.(
        'co-viewer/host-room/presence',
        Buffer.from(JSON.stringify({ peerId: 'other-guest', online: false }))
      );
    });

    expect(guestOnGuestDisconnected).not.toHaveBeenCalled();
    expect(guestOnHostDisconnected).not.toHaveBeenCalled();
  });

  it('guest calls onHostDisconnected for the host offline presence and MQTT close', () => {
    const onHostDisconnected = vi.fn();
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected,
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');

    act(() => {
      handler?.(
        'co-viewer/host-room/presence',
        Buffer.from(JSON.stringify({ peerId: 'host-room', online: false }))
      );
    });

    expect(onHostDisconnected).toHaveBeenCalledTimes(1);

    const closeHandler = getOnHandler(client, 'close');
    expect(closeHandler).not.toBeNull();
    act(() => {
      closeHandler?.();
    });

    expect(onHostDisconnected).toHaveBeenCalledTimes(2);
  });

  it('guest requests state when the host returns online after going offline', () => {
    const onConnected = vi.fn();
    const onHostDisconnected = vi.fn();
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected,
        onConnected,
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const presenceTopic = 'co-viewer/host-room/presence';

    act(() => {
      handler?.(
        presenceTopic,
        Buffer.from(JSON.stringify({ peerId: 'host-room', online: false }))
      );
      handler?.(
        presenceTopic,
        Buffer.from(JSON.stringify({ peerId: 'host-room', online: true }))
      );
      // A repeated online presence must not trigger another recovery.
      handler?.(
        presenceTopic,
        Buffer.from(JSON.stringify({ peerId: 'host-room', online: true }))
      );
    });

    expect(onHostDisconnected).toHaveBeenCalledTimes(1);
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(onConnected).toHaveBeenCalledWith(false);
  });

  it('does not treat the initial host online presence as a recovery', () => {
    const onConnected = vi.fn();
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected,
      })
    );

    const client = getMockClient();
    const handler = getOnHandler(client, 'message');

    act(() => {
      handler?.(
        'co-viewer/host-room/presence',
        Buffer.from(JSON.stringify({ peerId: 'host-room', online: true }))
      );
    });

    expect(onConnected).not.toHaveBeenCalled();
  });

  it('host does not call onHostDisconnected when MQTT closes', () => {
    const onHostDisconnected = vi.fn();
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected,
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const closeHandler = getOnHandler(client, 'close');
    expect(closeHandler).not.toBeNull();

    act(() => {
      closeHandler?.();
    });

    expect(onHostDisconnected).not.toHaveBeenCalled();
  });

  it('publishes offline presence before ending the client on unmount', () => {
    const { result, unmount } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const myId = result.current.myId as string;
    const client = getMockClient();

    unmount();

    const presenceCall = client.publish.mock.calls.find(
      ([topic]: [string]) => topic === 'co-viewer/host-room/presence'
    );
    expect(presenceCall).toBeDefined();

    const [, payload, opts] = presenceCall as [string, string, { qos: number; retain: boolean }];
    expect(JSON.parse(payload)).toEqual({ peerId: myId, online: false });
    expect(opts).toMatchObject({ qos: 1, retain: false });
    expect(client.end).toHaveBeenCalled();
    expect(client.publish.mock.invocationCallOrder[0]).toBeLessThan(
      client.end.mock.invocationCallOrder[0]
    );
  });

  it('host clears the retained state before ending the client on unmount', () => {
    const { result, unmount } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const roomId = result.current.roomId as string;
    const myId = result.current.myId as string;
    const client = getMockClient();

    unmount();

    const stateCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === `co-viewer/${roomId}/state`
    );
    expect(stateCalls).toHaveLength(1);
    const [, statePayload, stateOpts] = stateCalls[0] as [
      string,
      string,
      { qos: number; retain: boolean },
    ];
    expect(statePayload).toBe('');
    expect(stateOpts).toMatchObject({ qos: 1, retain: true });

    const stateCallIndex = client.publish.mock.calls.indexOf(stateCalls[0]);
    expect(client.publish.mock.invocationCallOrder[stateCallIndex]).toBeLessThan(
      client.end.mock.invocationCallOrder[0]
    );

    const presenceCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === `co-viewer/${roomId}/presence`
    );
    expect(presenceCalls).toHaveLength(1);
    const [, presencePayload] = presenceCalls[0] as [string, string];
    expect(JSON.parse(presencePayload)).toEqual({ peerId: myId, online: false });
  });

  it('guest unmount does not clear the host retained state', () => {
    const { unmount } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();

    unmount();

    const stateCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === 'co-viewer/host-room/state'
    );
    expect(stateCalls).toHaveLength(0);

    const presenceCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === 'co-viewer/host-room/presence'
    );
    expect(presenceCalls).toHaveLength(1);
    const [, presencePayload] = presenceCalls[0] as [string, string];
    expect(JSON.parse(presencePayload).online).toBe(false);
  });

  it('host clears retained state with best-effort qos0 on pagehide without ending the client', () => {
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const roomId = result.current.roomId as string;
    const client = getMockClient();
    const connectHandler = getOnHandler(client, 'connect');
    expect(connectHandler).not.toBeNull();

    act(() => {
      connectHandler?.();
    });
    client.publish.mockClear();

    dispatchPageHide(false);

    const stateCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === `co-viewer/${roomId}/state`
    );
    expect(stateCalls).toHaveLength(1);
    const [, statePayload, stateOpts] = stateCalls[0] as [
      string,
      string,
      { qos: number; retain: boolean },
    ];
    expect(statePayload).toBe('');
    expect(stateOpts).toMatchObject({ qos: 0, retain: true });
    expect(client.end).not.toHaveBeenCalled();
  });

  it('host does not clear state on a bfcache pagehide (persisted=true)', () => {
    const { result } = renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const roomId = result.current.roomId as string;
    const client = getMockClient();
    const connectHandler = getOnHandler(client, 'connect');

    act(() => {
      connectHandler?.();
    });
    client.publish.mockClear();

    dispatchPageHide(true);

    const stateCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === `co-viewer/${roomId}/state`
    );
    expect(stateCalls).toHaveLength(0);
    expect(client.end).not.toHaveBeenCalled();
  });

  it('guest pagehide does not clear the host retained state', () => {
    renderHook(() =>
      useMqttTransport({
        roomIdFromUrl: 'host-room',
        displayName: 'Guest',
        onMessage: vi.fn(),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      })
    );

    const client = getMockClient();
    const connectHandler = getOnHandler(client, 'connect');

    act(() => {
      connectHandler?.();
    });
    client.publish.mockClear();

    dispatchPageHide(false);

    const stateCalls = client.publish.mock.calls.filter(
      ([topic]: [string]) => topic === 'co-viewer/host-room/state'
    );
    expect(stateCalls).toHaveLength(0);
    expect(client.end).not.toHaveBeenCalled();
  });
});

describe('MQTT presence validation', () => {
  function useHostHarness({
    onGuestConnected,
    onGuestDisconnected,
  }: {
    onGuestConnected: ReturnType<typeof vi.fn>;
    onGuestDisconnected: ReturnType<typeof vi.fn>;
  }) {
    const roomSyncRef = { current: null as ReturnType<typeof useRoomSync> | null };
    const transport = useMqttTransport({
      roomIdFromUrl: null,
      displayName: 'Host',
      onMessage: (msg, fromPeerId) => roomSyncRef.current?.handleIncoming(msg, fromPeerId),
      onGuestConnected: (peerId, name) => {
        onGuestConnected(peerId, name);
        roomSyncRef.current?.onGuestJoined(peerId, name);
      },
      onGuestDisconnected: (peerId) => {
        onGuestDisconnected(peerId);
        roomSyncRef.current?.onGuestLeft(peerId);
      },
      onHostDisconnected: vi.fn(),
      onConnected: vi.fn(),
    });
    const roomSync = useRoomSync({
      isHost: transport.isHost,
      myId: transport.myId,
      connected: transport.connected,
      myName: 'Host',
      broadcast: transport.broadcast,
      sendTo: transport.sendTo,
      relayGuestCommands: false,
    });
    roomSyncRef.current = roomSync;
    return { transport, roomSync };
  }

  function publishedParticipantMessages(client: ReturnType<typeof getMockClient>, roomId: string) {
    return client.publish.mock.calls
      .filter(([topic]: [string]) => topic === `co-viewer/${roomId}/sync`)
      .map(([, payload]: [string, string]) => JSON.parse(payload) as SyncMessage)
      .filter((msg) => msg.type === 'PARTICIPANTS');
  }

  it('drops empty, whitespace-only, and overlong peer ids without adding a guest', () => {
    const onGuestConnected = vi.fn();
    const onGuestDisconnected = vi.fn();
    const { result } = renderHook(() =>
      useHostHarness({ onGuestConnected, onGuestDisconnected })
    );
    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const roomId = result.current.transport.roomId as string;
    const presenceTopic = `co-viewer/${roomId}/presence`;

    client.publish.mockClear();

    act(() => {
      for (const peerId of ['', '   ', 'x'.repeat(MAX_SYNC_PEER_ID_LENGTH + 1)]) {
        handler?.(presenceTopic, Buffer.from(JSON.stringify({ peerId, name: 'Mallory', online: true })));
      }
    });

    expect(onGuestConnected).not.toHaveBeenCalled();
    expect(result.current.roomSync.participants.some((p) => !p.isHost)).toBe(false);
    expect(publishedParticipantMessages(client, roomId)).toHaveLength(0);
  });

  it('accepts a valid online presence once and adds the guest', () => {
    const onGuestConnected = vi.fn();
    const onGuestDisconnected = vi.fn();
    const { result } = renderHook(() =>
      useHostHarness({ onGuestConnected, onGuestDisconnected })
    );
    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const roomId = result.current.transport.roomId as string;
    const presenceTopic = `co-viewer/${roomId}/presence`;

    client.publish.mockClear();

    act(() => {
      handler?.(presenceTopic, Buffer.from(JSON.stringify({ peerId: 'guest-1', name: 'Alice', online: true })));
    });

    expect(onGuestConnected).toHaveBeenCalledTimes(1);
    expect(onGuestConnected).toHaveBeenCalledWith('guest-1', 'Alice');
    expect(result.current.roomSync.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ peerId: 'guest-1', name: 'Alice', isHost: false }),
      ])
    );
    expect(publishedParticipantMessages(client, roomId)).toHaveLength(1);
  });

  it('rejects an overlong display name without retaining it', () => {
    const onGuestConnected = vi.fn();
    const onGuestDisconnected = vi.fn();
    const { result } = renderHook(() =>
      useHostHarness({ onGuestConnected, onGuestDisconnected })
    );
    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const roomId = result.current.transport.roomId as string;
    const presenceTopic = `co-viewer/${roomId}/presence`;
    const longName = 'x'.repeat(MAX_SYNC_DISPLAY_NAME_LENGTH + 1);

    client.publish.mockClear();

    act(() => {
      handler?.(
        presenceTopic,
        Buffer.from(JSON.stringify({ peerId: 'guest-1', name: longName, online: true }))
      );
    });

    expect(onGuestConnected).not.toHaveBeenCalled();
    expect(result.current.roomSync.participants.some((p) => p.name === longName)).toBe(false);
    expect(publishedParticipantMessages(client, roomId)).toHaveLength(0);
  });

  it('ignores invalid offline presence without removing an existing guest', () => {
    const onGuestConnected = vi.fn();
    const onGuestDisconnected = vi.fn();
    const { result } = renderHook(() =>
      useHostHarness({ onGuestConnected, onGuestDisconnected })
    );
    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    const roomId = result.current.transport.roomId as string;
    const presenceTopic = `co-viewer/${roomId}/presence`;

    act(() => {
      handler?.(
        presenceTopic,
        Buffer.from(JSON.stringify({ peerId: 'guest-1', name: 'Alice', online: true }))
      );
    });

    client.publish.mockClear();

    act(() => {
      handler?.(presenceTopic, Buffer.from(JSON.stringify({ peerId: '', online: false })));
      handler?.(presenceTopic, Buffer.from(JSON.stringify({ peerId: '   ', online: false })));
      handler?.(
        presenceTopic,
        Buffer.from(
          JSON.stringify({
            peerId: 'guest-1',
            name: 'x'.repeat(MAX_SYNC_DISPLAY_NAME_LENGTH + 1),
            online: false,
          })
        )
      );
    });

    expect(onGuestDisconnected).not.toHaveBeenCalled();
    expect(result.current.roomSync.participants).toEqual(
      expect.arrayContaining([expect.objectContaining({ peerId: 'guest-1', name: 'Alice' })])
    );
    expect(publishedParticipantMessages(client, roomId)).toHaveLength(0);
  });
});

describe('MQTT bus host relay', () => {
  const QUEUE: QueueItem[] = [
    { id: 'youtube:abc123def45', platform: 'youtube', videoId: 'abc123def45', addedBy: 'Guest' },
  ];

  it('re-publishes a guest Controller QUEUE_UPDATE as host-authoritative over the bus', () => {
    function useHostHarness() {
      const roomSyncRef = { current: null as ReturnType<typeof useRoomSync> | null };
      const transport = useMqttTransport({
        roomIdFromUrl: null,
        displayName: 'Host',
        onMessage: (msg, fromPeerId) => roomSyncRef.current?.handleIncoming(msg, fromPeerId),
        onGuestConnected: vi.fn(),
        onGuestDisconnected: vi.fn(),
        onHostDisconnected: vi.fn(),
        onConnected: vi.fn(),
      });
      const roomSync = useRoomSync({
        isHost: transport.isHost,
        myId: transport.myId,
        connected: transport.connected,
        myName: 'Host',
        broadcast: transport.broadcast,
        sendTo: transport.sendTo,
        relayGuestCommands: (transport.topology ?? 'star') === 'star',
      });
      roomSyncRef.current = roomSync;
      return { transport, roomSync };
    }

    const { result } = renderHook(() => useHostHarness());
    const client = getMockClient();
    const handler = getOnHandler(client, 'message');
    expect(handler).not.toBeNull();
    const roomId = result.current.transport.roomId as string;
    const guestUpdate: SyncMessage = {
      type: 'QUEUE_UPDATE',
      queue: QUEUE,
      currentId: QUEUE[0].id,
      currentTime: 0,
      restart: true,
      senderId: 'guest-1',
    };

    act(() => {
      handler?.(`co-viewer/${roomId}/state`, Buffer.from(JSON.stringify(guestUpdate)));
    });

    // Guests reject the guest-attributed original publish, so the host must
    // relay it as its own message and keep the original sender for echo
    // suppression.
    expect(client.publish).toHaveBeenCalledTimes(1);
    const stateCall = client.publish.mock.calls.find(
      ([topic]: [string]) => topic === `co-viewer/${roomId}/state`
    );
    expect(stateCall).toBeDefined();
    const [, statePayload] = stateCall as [string, string];
    expect(JSON.parse(statePayload)).toEqual({
      ...guestUpdate,
      senderId: result.current.transport.myId,
      relayedFrom: 'guest-1',
    });
  });
});
