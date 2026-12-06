/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRoomSync } from './useRoomSync';
import type { Participant, PlayerController, SyncMessage } from '../types';

function makeController(): PlayerController {
  return {
    loadMedia: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    seekTo: vi.fn(),
    getCurrentTime: vi.fn(() => 0),
    getIsPlaying: vi.fn(() => false),
  };
}

function mount(isHost: boolean, id: string) {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost,
      myId: id,
      connected: true,
      myName: isHost ? 'Host' : 'Guest',
      broadcast,
      sendTo,
      hostPeerId: isHost ? null : 'host-1',
    })
  );
  result.current.controllerRef.current = makeController();
  return { result, broadcast };
}

function chat(overrides: Partial<Extract<SyncMessage, { type: 'CHAT_MESSAGE' }>> = {}) {
  return {
    type: 'CHAT_MESSAGE' as const,
    peerId: 'viewer-1',
    name: 'Viewer',
    text: 'hello',
    timestamp: 1,
    senderId: 'viewer-1',
    ...overrides,
  };
}

describe('useRoomSync · chat attribution (#88)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('drops guest chat that claims the host identity', () => {
    const { result, broadcast } = mount(true, 'host-1');
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        chat({ peerId: 'host-1', senderId: 'host-1', name: 'Host' }),
        'viewer-1'
      );
    });

    expect(result.current.chat).toHaveLength(0);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('attributes guest chat to the confirmed participant name and relays it', () => {
    const { result, broadcast } = mount(true, 'host-1');
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(chat({ name: 'Host' }), 'viewer-1');
    });

    expect(result.current.chat).toHaveLength(1);
    expect(result.current.chat[0].name).toBe('Viewer');
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(chat({ name: 'Viewer' }));
  });

  it('drops chat from a peer that is not a participant', () => {
    const { result, broadcast } = mount(true, 'host-1');
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(chat(), 'viewer-1');
    });

    expect(result.current.chat).toHaveLength(0);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('ignores guest-side chat whose sender and peer ids differ', () => {
    const { result } = mount(false, 'guest-2');
    const participants: Participant[] = [
      { peerId: 'guest-2', name: 'Guest', isHost: false, role: 'Viewer' },
      { peerId: 'host-1', name: 'Host (Host)', isHost: true, role: 'Host' },
      { peerId: 'viewer-1', name: 'Viewer', isHost: false, role: 'Viewer' },
    ];
    act(() => {
      result.current.handleIncoming(
        { type: 'PARTICIPANTS', participants, senderId: 'host-1' },
        'host-1'
      );
    });

    act(() => {
      result.current.handleIncoming(
        chat({ peerId: 'host-1', senderId: 'viewer-1' }),
        'host-1'
      );
    });

    expect(result.current.chat).toHaveLength(0);
  });

  it('uses the confirmed name on guests and strips the host display suffix', () => {
    const { result } = mount(false, 'guest-2');
    const participants: Participant[] = [
      { peerId: 'guest-2', name: 'Guest', isHost: false, role: 'Viewer' },
      { peerId: 'host-1', name: 'Host (Host)', isHost: true, role: 'Host' },
      { peerId: 'viewer-1', name: 'Viewer', isHost: false, role: 'Viewer' },
    ];
    act(() => {
      result.current.handleIncoming(
        { type: 'PARTICIPANTS', participants, senderId: 'host-1' },
        'host-1'
      );
      result.current.handleIncoming(chat({ name: 'Fake' }), 'viewer-1');
      result.current.handleIncoming(
        chat({ peerId: 'host-1', senderId: 'host-1', name: 'Fake' }),
        'host-1'
      );
    });

    expect(result.current.chat.map((m) => m.name)).toEqual(['Viewer', 'Host']);
  });
});
