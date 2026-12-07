/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRoomSync } from './useRoomSync';
import type { Participant } from '../types';

function participant(peerId: string, isHost = false): Participant {
  return {
    peerId,
    name: isHost ? 'Host' : peerId,
    isHost,
    role: isHost ? 'Host' : 'Viewer',
  };
}

function mountHost(myId = 'host-1') {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: true,
      myId,
      connected: true,
      myName: 'Host',
      broadcast,
      sendTo,
    })
  );
  return { result, broadcast, sendTo };
}

function mountGuest(myId = 'guest-1', hostPeerId?: string) {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: false,
      myId,
      connected: true,
      myName: 'Guest',
      broadcast,
      sendTo,
      ...(hostPeerId ? { hostPeerId } : {}),
    })
  );
  return { result, broadcast, sendTo };
}

function seedParticipants(
  result: ReturnType<typeof mountGuest>['result'],
  participants: Participant[],
  fromPeerId = 'host-1'
) {
  act(() => {
    result.current.handleIncoming(
      { type: 'PARTICIPANTS', participants, senderId: fromPeerId },
      fromPeerId
    );
  });
}

describe('useRoomSync · VC_PEER attribution', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('host ignores a forged sender and does not relay it', () => {
    const { result, broadcast } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'evil-1',
          inVc: true,
          senderId: 'evil-1',
        },
        'viewer-1'
      );
    });

    expect(result.current.vcPeers.has('evil-1')).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('host rejects a guest adding a different peer and relays only sanitized self-reports', () => {
    const { result, broadcast } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'evil-1',
          inVc: true,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });
    expect(result.current.vcPeers.has('evil-1')).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-1',
          inVc: true,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });

    expect(result.current.vcPeers.has('viewer-1')).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith({
      type: 'VC_PEER',
      peerId: 'viewer-1',
      inVc: true,
      senderId: 'host-1',
    });
  });

  it('host rejects a guest removing another peer from the call', () => {
    const { result, broadcast } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
      result.current.onGuestJoined('viewer-2', 'Viewer');
    });
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-2',
          inVc: true,
          senderId: 'viewer-2',
        },
        'viewer-2'
      );
    });
    expect(result.current.vcPeers.has('viewer-2')).toBe(true);
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-2',
          inVc: false,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });

    expect(result.current.vcPeers.has('viewer-2')).toBe(true);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('host still applies its own departure for a removed guest', () => {
    const { result } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-1',
          inVc: true,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });
    act(() => {
      result.current.onGuestLeft('viewer-1');
    });
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-1',
          inVc: false,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(result.current.vcPeers.has('viewer-1')).toBe(false);
  });

  it('guest ignores arbitrary peers but accepts host authority updates', () => {
    const { result } = mountGuest('guest-1', 'host-1');
    seedParticipants(result, [
      participant('host-1', true),
      participant('guest-1'),
      participant('guest-2'),
    ]);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'evil-1',
          inVc: true,
          senderId: 'evil-1',
        },
        'evil-1'
      );
    });
    expect(result.current.vcPeers.has('evil-1')).toBe(false);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'guest-2',
          inVc: true,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    expect(result.current.vcPeers.has('guest-2')).toBe(true);
  });

  it('guest accepts host authority cleanup for a peer missing from the roster', () => {
    const { result } = mountGuest('guest-1', 'host-1');
    seedParticipants(result, [
      participant('host-1', true),
      participant('guest-1'),
      participant('left-peer'),
    ]);
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'left-peer',
          inVc: true,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    expect(result.current.vcPeers.has('left-peer')).toBe(true);

    seedParticipants(result, [
      participant('host-1', true),
      participant('guest-1'),
    ]);
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'left-peer',
          inVc: false,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(result.current.vcPeers.has('left-peer')).toBe(false);
  });

});
