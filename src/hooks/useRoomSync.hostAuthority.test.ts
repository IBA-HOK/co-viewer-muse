/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRoomSync } from './useRoomSync';
import type {
  Participant,
  PlayerController,
  QueueItem,
  Role,
  SyncMessage,
} from '../types';

function makeController(overrides: Partial<PlayerController> = {}): PlayerController {
  return {
    loadMedia: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    seekTo: vi.fn(),
    getCurrentTime: vi.fn(() => 30),
    getIsPlaying: vi.fn(() => false),
    ...overrides,
  };
}

function mount(options: {
  isHost: boolean;
  id: string;
  controller?: PlayerController;
  relayGuestCommands?: boolean;
}) {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: options.isHost,
      myId: options.id,
      connected: true,
      myName: options.isHost ? 'Host' : 'Guest',
      broadcast,
      sendTo,
      hostPeerId: options.isHost ? null : 'host-1',
      ...(options.relayGuestCommands === undefined
        ? {}
        : { relayGuestCommands: options.relayGuestCommands }),
    })
  );
  if (options.controller) {
    result.current.controllerRef.current = options.controller;
  }
  return { result, broadcast, sendTo };
}

function setParticipants(
  result: ReturnType<typeof mount>['result'],
  participants: Participant[]
) {
  act(() => {
    result.current.handleIncoming(
      { type: 'PARTICIPANTS', participants, senderId: 'host-1' },
      'host-1'
    );
  });
}

describe('useRoomSync · host-authoritative guest operations (#82)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends a guest Controller operation to the host instead of broadcasting it', () => {
    const { result, broadcast, sendTo } = mount({ isHost: false, id: 'guest-1' });
    setParticipants(result, [
      { peerId: 'guest-1', name: 'Guest', isHost: false, role: 'Controller' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    act(() => {
      result.current.reportLocalEvent({ kind: 'PLAY', currentTime: 12 });
      result.current.reportLocalEvent({ kind: 'PAUSE', currentTime: 13 });
      result.current.localSeek(20);
    });

    expect(broadcast).not.toHaveBeenCalled();
    expect(sendTo).toHaveBeenNthCalledWith(1, 'host-1', {
      type: 'PLAY',
      currentTime: 12,
      senderId: 'guest-1',
    });
    expect(sendTo).toHaveBeenNthCalledWith(2, 'host-1', {
      type: 'PAUSE',
      currentTime: 13,
      senderId: 'guest-1',
    });
    expect(sendTo).toHaveBeenNthCalledWith(3, 'host-1', {
      type: 'SEEK',
      currentTime: 20,
      senderId: 'guest-1',
    });
  });

  it('applies a permitted guest operation on the host and re-broadcasts authoritative state', () => {
    const controller = makeController();
    const host = mount({ isHost: true, id: 'host-1', controller });
    const guest = mount({ isHost: false, id: 'guest-1' });
    const other = mount({ isHost: false, id: 'guest-2' });

    setParticipants(host.result, [
      { peerId: 'guest-1', name: 'Guest 1', isHost: false, role: 'Controller' },
      { peerId: 'guest-2', name: 'Guest 2', isHost: false, role: 'Viewer' },
    ]);
    setParticipants(other.result, [
      { peerId: 'guest-1', name: 'Guest 1', isHost: false, role: 'Controller' },
      { peerId: 'guest-2', name: 'Guest 2', isHost: false, role: 'Viewer' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    const command = {
      type: 'SEEK' as const,
      currentTime: 42,
      senderId: 'guest-1',
    };
    act(() => {
      host.result.current.handleIncoming(command, 'guest-1');
    });

    expect(controller.seekTo).toHaveBeenCalledWith(42);
    const authorityMessage = host.broadcast.mock.calls
      .map(([msg]) => msg)
      .find((msg) => msg.type === 'SEEK');
    expect(authorityMessage).toEqual({
      type: 'SEEK',
      currentTime: 42,
      relayedFrom: 'guest-1',
      senderId: 'host-1',
    });

    const otherController = makeController();
    other.result.current.controllerRef.current = otherController;
    act(() => {
      other.result.current.handleIncoming(authorityMessage, 'host-1');
    });
    expect(otherController.seekTo).toHaveBeenCalledWith(42);
  });

  it('ignores the host relay of its own PLAY/PAUSE/SEEK echoes', () => {
    const controller = makeController();
    const guest = mount({ isHost: false, id: 'guest-1', controller });
    setParticipants(guest.result, [
      { peerId: 'guest-1', name: 'G1', isHost: false, role: 'Controller' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    act(() => {
      guest.result.current.handleIncoming(
        { type: 'PLAY', currentTime: 10, relayedFrom: 'guest-1', senderId: 'host-1' },
        'host-1'
      );
      guest.result.current.handleIncoming(
        { type: 'PAUSE', currentTime: 10, relayedFrom: 'guest-1', senderId: 'host-1' },
        'host-1'
      );
      guest.result.current.handleIncoming(
        { type: 'SEEK', currentTime: 10, relayedFrom: 'guest-1', senderId: 'host-1' },
        'host-1'
      );
    });

    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
  });

  it('ignores stale echoes after two rapid local seeks and keeps the latest position', () => {
    const controller = makeController();
    const guest = mount({ isHost: false, id: 'guest-1', controller });
    setParticipants(guest.result, [
      { peerId: 'guest-1', name: 'G1', isHost: false, role: 'Controller' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    act(() => {
      guest.result.current.localSeek(10);
      guest.result.current.localSeek(40);
    });
    act(() => {
      guest.result.current.handleIncoming(
        { type: 'SEEK', currentTime: 10, relayedFrom: 'guest-1', senderId: 'host-1' },
        'host-1'
      );
      guest.result.current.handleIncoming(
        { type: 'SEEK', currentTime: 40, relayedFrom: 'guest-1', senderId: 'host-1' },
        'host-1'
      );
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(2);
    expect(controller.seekTo).toHaveBeenNthCalledWith(1, 10);
    expect(controller.seekTo).toHaveBeenNthCalledWith(2, 40);
  });

  it('applies another guest’s host-relayed SEEK', () => {
    const controller = makeController();
    const guest = mount({ isHost: false, id: 'guest-2', controller });
    setParticipants(guest.result, [
      { peerId: 'guest-1', name: 'G1', isHost: false, role: 'Controller' },
      { peerId: 'guest-2', name: 'G2', isHost: false, role: 'Viewer' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    act(() => {
      guest.result.current.handleIncoming(
        { type: 'SEEK', currentTime: 30, relayedFrom: 'guest-1', senderId: 'host-1' },
        'host-1'
      );
    });

    expect(controller.seekTo).toHaveBeenCalledWith(30);
  });

  it('rejects an operation from a guest without permission at the host', () => {
    const controller = makeController();
    const host = mount({ isHost: true, id: 'host-1', controller });
    setParticipants(host.result, [
      { peerId: 'viewer-1', name: 'Viewer', isHost: false, role: 'Viewer' },
    ]);

    act(() => {
      host.result.current.handleIncoming(
        { type: 'PLAY', currentTime: 0, senderId: 'viewer-1' },
        'viewer-1'
      );
      host.result.current.handleIncoming(
        { type: 'PAUSE', currentTime: 0, senderId: 'viewer-1' },
        'viewer-1'
      );
      host.result.current.handleIncoming(
        { type: 'SEEK', currentTime: 99, senderId: 'viewer-1' },
        'viewer-1'
      );
    });

    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(host.broadcast).not.toHaveBeenCalled();
  });

  it('rejects a forged sender id at the host', () => {
    const controller = makeController();
    const host = mount({ isHost: true, id: 'host-1', controller });
    setParticipants(host.result, [
      { peerId: 'viewer-1', name: 'Viewer', isHost: false, role: 'Viewer' },
      { peerId: 'controller-1', name: 'Controller', isHost: false, role: 'Controller' },
    ]);

    act(() => {
      host.result.current.handleIncoming(
        { type: 'PLAY', currentTime: 0, senderId: 'controller-1' },
        'viewer-1'
      );
    });

    expect(controller.play).not.toHaveBeenCalled();
    expect(host.broadcast).not.toHaveBeenCalled();
  });

  it('uses the same host-authoritative path for non-local media', () => {
    const controller = makeController();
    const host = mount({ isHost: true, id: 'host-1', controller });
    setParticipants(host.result, [
      { peerId: 'controller-1', name: 'C', isHost: false, role: 'Controller' },
    ]);

    act(() => {
      host.result.current.handleIncoming(
        { type: 'PLAY', currentTime: 7, senderId: 'controller-1' },
        'controller-1'
      );
    });

    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(host.broadcast).toHaveBeenCalledWith({
      type: 'PLAY',
      currentTime: 30,
      relayedFrom: 'controller-1',
      senderId: 'host-1',
    });
  });

  it('ignores a peer-to-peer playback command that did not come from the host', () => {
    const controller = makeController();
    const guest = mount({ isHost: false, id: 'guest-2', controller });
    setParticipants(guest.result, [
      { peerId: 'guest-1', name: 'G1', isHost: false, role: 'Controller' },
      { peerId: 'guest-2', name: 'G2', isHost: false, role: 'Viewer' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    act(() => {
      guest.result.current.handleIncoming(
        { type: 'SEEK', currentTime: 55, senderId: 'guest-1' },
        'guest-1'
      );
    });

    expect(controller.seekTo).not.toHaveBeenCalled();
  });

  it('still respects the drive-mode permission override at the host', () => {
    const controller = makeController();
    const host = mount({ isHost: true, id: 'host-1', controller });
    setParticipants(host.result, [
      { peerId: 'viewer-1', name: 'Viewer', isHost: false, role: 'Viewer' },
    ]);
    act(() => {
      host.result.current.setDriveMode(true);
    });
    host.broadcast.mockClear();

    act(() => {
      host.result.current.handleIncoming(
        { type: 'PAUSE', currentTime: 1, senderId: 'viewer-1' },
        'viewer-1'
      );
    });

    expect(controller.pause).toHaveBeenCalledTimes(1);
    expect(host.broadcast).toHaveBeenCalledWith({
      type: 'PAUSE',
      currentTime: 30,
      relayedFrom: 'viewer-1',
      senderId: 'host-1',
    });
  });
});

describe('useRoomSync · QUEUE_UPDATE authority (#93)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const QUEUE: QueueItem[] = [
    {
      id: 'youtube:abc123def45',
      platform: 'youtube',
      videoId: 'abc123def45',
      addedBy: 'Guest 1',
    },
  ];

  function guestUpdate(overrides: Partial<SyncMessage> = {}): SyncMessage {
    return {
      type: 'QUEUE_UPDATE',
      queue: QUEUE,
      currentId: QUEUE[0].id,
      currentTime: 5,
      restart: true,
      senderId: 'guest-2',
      ...overrides,
    } as SyncMessage;
  }

  it('rejects a direct QUEUE_UPDATE from another guest on a guest', () => {
    const controller = makeController();
    const guest = mount({ isHost: false, id: 'guest-1', controller });
    setParticipants(guest.result, [
      { peerId: 'guest-2', name: 'Guest 2', isHost: false, role: 'Viewer' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    act(() => {
      guest.result.current.handleIncoming(guestUpdate(), 'guest-2');
    });

    expect(guest.result.current.queue).toEqual([]);
    expect(guest.result.current.currentId).toBeNull();
    expect(controller.loadMedia).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('applies a host-relayed QUEUE_UPDATE and skips its own restart echo', () => {
    const controller = makeController();
    const guest = mount({ isHost: false, id: 'guest-1', controller });
    setParticipants(guest.result, [
      { peerId: 'guest-1', name: 'Guest 1', isHost: false, role: 'Controller' },
      { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
    ]);

    act(() => {
      guest.result.current.handleIncoming(
        guestUpdate({
          senderId: 'host-1',
          relayedFrom: 'guest-2',
          restart: false,
        }),
        'host-1'
      );
    });

    expect(guest.result.current.queue).toEqual(QUEUE);
    expect(guest.result.current.currentId).toBe(QUEUE[0].id);
    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(controller.seekTo).toHaveBeenCalledWith(5);
    expect(controller.play).toHaveBeenCalled();

    // Restart locally (as the room's Controller), then receive the host's
    // relayed echo of that same restart.
    act(() => {
      guest.result.current.goToItem(QUEUE[0].id);
    });
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();

    act(() => {
      guest.result.current.handleIncoming(
        guestUpdate({
          senderId: 'host-1',
          relayedFrom: 'guest-1',
        }),
        'host-1'
      );
    });

    expect(controller.loadMedia).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('relays a permitted Controller QUEUE_UPDATE as the host even without star relaying', () => {
    const controller = makeController();
    const host = mount({
      isHost: true,
      id: 'host-1',
      controller,
      relayGuestCommands: false,
    });
    setParticipants(host.result, [
      { peerId: 'guest-1', name: 'Guest 1', isHost: false, role: 'Controller' },
    ]);

    act(() => {
      host.result.current.handleIncoming(guestUpdate(), 'guest-2');
    });
    expect(host.result.current.queue).toEqual([]);
    expect(host.broadcast).not.toHaveBeenCalled();

    act(() => {
      host.result.current.handleIncoming(
        guestUpdate({ senderId: 'guest-1' }),
        'guest-1'
      );
    });

    expect(host.result.current.queue).toEqual(QUEUE);
    expect(host.result.current.currentId).toBe(QUEUE[0].id);
    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(host.broadcast).toHaveBeenCalledTimes(1);
    expect(host.broadcast).toHaveBeenCalledWith({
      type: 'QUEUE_UPDATE',
      queue: QUEUE,
      currentId: QUEUE[0].id,
      currentTime: 5,
      restart: true,
      senderId: 'host-1',
      relayedFrom: 'guest-1',
    });
  });

  it('does not apply or relay a Viewer QUEUE_UPDATE at the host', () => {
    const controller = makeController();
    const host = mount({
      isHost: true,
      id: 'host-1',
      controller,
      relayGuestCommands: false,
    });
    setParticipants(host.result, [
      { peerId: 'guest-2', name: 'Guest 2', isHost: false, role: 'Viewer' },
    ]);

    act(() => {
      host.result.current.handleIncoming(guestUpdate(), 'guest-2');
    });

    expect(host.result.current.queue).toEqual([]);
    expect(host.result.current.currentId).toBeNull();
    expect(controller.loadMedia).not.toHaveBeenCalled();
    expect(host.broadcast).not.toHaveBeenCalled();
  });
});
