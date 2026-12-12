/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRoomSync } from './useRoomSync';
import type { PlayerController, QueueItem, SyncMessage } from '../types';

const QUEUE: QueueItem[] = [
  { id: 'youtube:abc123def45', platform: 'youtube', videoId: 'abc123def45', addedBy: 'Host' },
];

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

function snapshot(isPlaying: boolean): SyncMessage {
  return {
    type: 'STATE_SNAPSHOT',
    platform: 'youtube',
    videoId: 'abc123def45',
    currentTime: 42,
    isPlaying,
    queue: QUEUE,
    currentId: QUEUE[0].id,
    senderId: 'host-1',
  };
}

function mountGuest(controller: PlayerController) {
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: false,
      myId: 'guest-1',
      connected: true,
      myName: 'Guest',
      broadcast: vi.fn(),
      sendTo: vi.fn(),
    })
  );
  result.current.controllerRef.current = controller;
  return result;
}

function mountHost(controller: PlayerController) {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: true,
      myId: 'host-1',
      connected: true,
      myName: 'Host',
      broadcast,
      sendTo,
    })
  );
  result.current.controllerRef.current = controller;
  return { result, broadcast, sendTo };
}

function seedQueue(
  result: ReturnType<typeof mountHost>['result'],
  videoIds: string[]
) {
  for (const videoId of videoIds) {
    act(() => {
      result.current.localLoadMedia('youtube', videoId);
    });
  }
}

function lastQueueUpdate(broadcast: ReturnType<typeof vi.fn>): SyncMessage | undefined {
  const updates = broadcast.mock.calls
    .map((call) => call[0] as SyncMessage)
    .filter((msg) => msg.type === 'QUEUE_UPDATE');
  return updates[updates.length - 1];
}

describe('useRoomSync · STATE_SNAPSHOT playback state', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('pauses after loading when the host snapshot is paused', () => {
    const controller = makeController();
    const result = mountGuest(controller);

    act(() => {
      result.current.handleIncoming(snapshot(false), 'host-1');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(controller.seekTo).toHaveBeenCalledWith(42);
    expect(controller.pause).toHaveBeenCalledTimes(1);
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('plays after loading when the host snapshot is playing', () => {
    const controller = makeController();
    const result = mountGuest(controller);

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(controller.seekTo).toHaveBeenCalledWith(42);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
  });
});

describe('useRoomSync · queue item switch starts at zero', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('seeks to zero and broadcasts currentTime 0 in goToItem', () => {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    seedQueue(result, ['first000001', 'second00001']);
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();
    // The IFrame API can still report the previous video's playhead here.
    vi.mocked(controller.getCurrentTime).mockReturnValue(30);

    act(() => {
      result.current.goToItem('youtube:second00001');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('second00001');
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(lastQueueUpdate(broadcast)?.currentTime).toBe(0);
  });

  it('restarts from zero when the current item is reselected', () => {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    seedQueue(result, ['first000001']);
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();
    vi.mocked(controller.getCurrentTime).mockReturnValue(30);

    act(() => {
      result.current.goToItem('youtube:first000001');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('first000001');
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(lastQueueUpdate(broadcast)).toMatchObject({
      type: 'QUEUE_UPDATE',
      currentId: 'youtube:first000001',
      currentTime: 0,
      restart: true,
    });
  });

  it('does not mark a switch to a different queue item as a restart', () => {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    seedQueue(result, ['first000001', 'second00001']);

    act(() => {
      result.current.goToItem('youtube:second00001');
    });

    expect(lastQueueUpdate(broadcast)).toMatchObject({
      type: 'QUEUE_UPDATE',
      currentId: 'youtube:second00001',
      currentTime: 0,
    });
    expect(lastQueueUpdate(broadcast)?.restart).toBeUndefined();
  });

  it('reloads and plays at zero on a guest for a restarted current item', () => {
    const controller = makeController();
    const result = mountGuest(controller);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: QUEUE,
          currentId: QUEUE[0].id,
          currentTime: 25,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: QUEUE,
          currentId: QUEUE[0].id,
          currentTime: 0,
          restart: true,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controller.loadMedia).toHaveBeenCalledTimes(1);
    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(result.current.isPlaying).toBe(true);
  });

  it('does not reload for a non-restart update of the same current item', () => {
    const controller = makeController();
    const result = mountGuest(controller);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: QUEUE,
          currentId: QUEUE[0].id,
          currentTime: 25,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: QUEUE,
          currentId: QUEUE[0].id,
          currentTime: 25,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controller.loadMedia).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('applies its own restart echo without reloading the player twice', () => {
    const controller = makeController();
    const result = mountGuest(controller);
    const updatedQueue: QueueItem[] = [
      ...QUEUE,
      { id: 'youtube:extra000001', platform: 'youtube', videoId: 'extra000001', addedBy: 'Host' },
    ];

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: QUEUE,
          currentId: QUEUE[0].id,
          currentTime: 25,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: updatedQueue,
          currentId: QUEUE[0].id,
          currentTime: 0,
          restart: true,
          senderId: 'guest-1',
        },
        'guest-1'
      );
    });

    expect(result.current.queue).toHaveLength(2);
    expect(result.current.currentId).toBe(QUEUE[0].id);
    expect(controller.loadMedia).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('reloads on the host when a guest Controller restarts the current item', () => {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    seedQueue(result, ['first000001']);
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: [
            {
              id: 'youtube:first000001',
              platform: 'youtube',
              videoId: 'first000001',
              addedBy: 'Host',
            },
          ],
          currentId: 'youtube:first000001',
          currentTime: 0,
          restart: true,
          senderId: 'guest-1',
        },
        'guest-1'
      );
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('first000001');
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(lastQueueUpdate(broadcast)).toMatchObject({
      type: 'QUEUE_UPDATE',
      currentId: 'youtube:first000001',
      currentTime: 0,
      restart: true,
      senderId: 'host-1',
      relayedFrom: 'guest-1',
    });
  });

  it('seeks to zero when removal advances to a replacement item', () => {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    seedQueue(result, ['first000001', 'second00001']);
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();
    vi.mocked(controller.getCurrentTime).mockReturnValue(30);

    act(() => {
      result.current.removeFromQueue('youtube:first000001');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('second00001');
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(lastQueueUpdate(broadcast)?.currentTime).toBe(0);
  });

  it('advances to the next item when removing the current middle item', () => {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    seedQueue(result, ['first000001', 'second00001', 'third000001']);
    act(() => {
      result.current.goToItem('youtube:second00001');
    });
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();

    act(() => {
      result.current.removeFromQueue('youtube:second00001');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('third000001');
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(lastQueueUpdate(broadcast)).toMatchObject({
      type: 'QUEUE_UPDATE',
      currentId: 'youtube:third000001',
      currentTime: 0,
    });
  });

  it('falls back to the previous item when removing the last current item', () => {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    seedQueue(result, ['first000001', 'second00001', 'third000001']);
    act(() => {
      result.current.goToItem('youtube:third000001');
    });
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    vi.mocked(controller.play).mockClear();

    act(() => {
      result.current.removeFromQueue('youtube:third000001');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('second00001');
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(lastQueueUpdate(broadcast)).toMatchObject({
      type: 'QUEUE_UPDATE',
      currentId: 'youtube:second00001',
      currentTime: 0,
    });
  });

  it('loads and seeks to zero on the guest for a queue update', () => {
    const controller = makeController();
    const result = mountGuest(controller);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: QUEUE,
          currentId: QUEUE[0].id,
          currentTime: 0,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
  });
});

describe('useRoomSync · JOIN gesture playback', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountGuestWithBroadcast(controller: PlayerController) {
    const broadcast = vi.fn();
    const { result } = renderHook(() =>
      useRoomSync({
        isHost: false,
        myId: 'guest-1',
        connected: true,
        myName: 'Guest',
        broadcast,
        sendTo: vi.fn(),
      })
    );
    result.current.controllerRef.current = controller;
    return { result, broadcast };
  }

  it('plays before any room state arrives and suppresses the local sync', () => {
    const controller = makeController();
    const { result } = mountGuestWithBroadcast(controller);

    expect(result.current.hasReceivedRoomState).toBe(false);

    act(() => {
      result.current.playForGesture();
    });

    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
    expect(result.current.isRemoteSyncingRef.current).toBe(true);
  });

  it('marks the room state as received on STATE_SNAPSHOT', () => {
    const controller = makeController();
    const { result } = mountGuestWithBroadcast(controller);

    act(() => {
      result.current.handleIncoming(snapshot(false), 'host-1');
    });

    expect(result.current.hasReceivedRoomState).toBe(true);
  });

  it('marks the room state as received on SYNC_PING', () => {
    const controller = makeController();
    const { result } = mountGuestWithBroadcast(controller);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'SYNC_PING',
          currentTime: 10,
          isPlaying: false,
          sentAt: Date.now(),
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(result.current.hasReceivedRoomState).toBe(true);
  });

  it('does not start playback after a paused snapshot', () => {
    const controller = makeController();
    const { result, broadcast } = mountGuestWithBroadcast(controller);

    act(() => {
      result.current.handleIncoming(snapshot(false), 'host-1');
    });
    vi.mocked(controller.play).mockClear();
    vi.mocked(controller.pause).mockClear();
    broadcast.mockClear();

    act(() => {
      result.current.playForGesture();
    });

    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).toHaveBeenCalledTimes(1);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('still starts playback after a playing snapshot', () => {
    const controller = makeController();
    const { result, broadcast } = mountGuestWithBroadcast(controller);

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
    });
    vi.mocked(controller.play).mockClear();
    broadcast.mockClear();

    act(() => {
      result.current.playForGesture();
    });

    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('does not broadcast PLAY for a Controller when the room is paused', () => {
    const controller = makeController();
    const { result, broadcast } = mountGuestWithBroadcast(controller);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'PARTICIPANTS',
          participants: [
            { peerId: 'guest-1', name: 'Guest', isHost: false, role: 'Controller' },
          ],
          senderId: 'host-1',
        },
        'host-1'
      );
      result.current.handleIncoming(snapshot(false), 'host-1');
    });
    broadcast.mockClear();

    act(() => {
      result.current.playForGesture();
    });

    expect(controller.play).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('useRoomSync · chat sequence', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps incrementing chatSeq after the chat array reaches 200 messages', () => {
    const result = mountGuest(makeController());

    act(() => {
      for (let i = 1; i <= 201; i++) {
        result.current.handleIncoming(
          {
            type: 'CHAT_MESSAGE',
            peerId: 'peer-a',
            name: 'Peer A',
            text: `message ${i}`,
            timestamp: i,
            senderId: 'peer-a',
          },
          'peer-a'
        );
      }
    });

    expect(result.current.chat).toHaveLength(200);
    expect(result.current.chatSeq).toBe(201);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'CHAT_MESSAGE',
          peerId: 'peer-a',
          name: 'Peer A',
          text: 'message 202',
          timestamp: 202,
          senderId: 'peer-a',
        },
        'peer-a'
      );
    });

    expect(result.current.chat).toHaveLength(200);
    expect(result.current.chatSeq).toBe(202);
  });

  it('increments chatSeq only once for a duplicate CHAT_MESSAGE id', () => {
    const result = mountGuest(makeController());
    const message = {
      type: 'CHAT_MESSAGE' as const,
      peerId: 'peer-a',
      name: 'Peer A',
      text: 'duplicate',
      timestamp: 1,
      senderId: 'peer-a',
    };

    act(() => {
      result.current.handleIncoming(message, 'peer-a');
      result.current.handleIncoming(message, 'peer-a');
    });

    expect(result.current.chat).toHaveLength(1);
    expect(result.current.chatSeq).toBe(1);
  });

  it('increments chatSeq for locally sent chat messages', () => {
    const result = mountGuest(makeController());

    act(() => {
      result.current.sendChat('hello');
    });

    expect(result.current.chat).toHaveLength(1);
    expect(result.current.chatSeq).toBe(1);
  });
});

describe('useRoomSync · STATE_SNAPSHOT before the controller is ready', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountGuestWithoutController() {
    return renderHook(() =>
      useRoomSync({
        isHost: false,
        myId: 'guest-1',
        connected: true,
        myName: 'Guest',
        broadcast: vi.fn(),
        sendTo: vi.fn(),
      })
    ).result;
  }

  it('seeks and plays once when a playing snapshot is applied on ready', () => {
    const result = mountGuestWithoutController();

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
    });

    const controller = makeController();
    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
      result.current.onControllerReady();
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(42);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('seeks and pauses once when a paused snapshot is applied on ready', () => {
    const result = mountGuestWithoutController();

    act(() => {
      result.current.handleIncoming(snapshot(false), 'host-1');
    });

    const controller = makeController();
    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(42);
    expect(controller.pause).toHaveBeenCalledTimes(1);
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('applies a pause that arrives after the pending snapshot on ready', () => {
    const result = mountGuestWithoutController();

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
      result.current.handleIncoming(
        { type: 'PAUSE', currentTime: 50, senderId: 'host-1' },
        'host-1'
      );
    });

    const controller = makeController();
    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(50);
    expect(controller.pause).toHaveBeenCalledTimes(1);
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('applies a play that arrives after the pending snapshot on ready', () => {
    const result = mountGuestWithoutController();

    act(() => {
      result.current.handleIncoming(snapshot(false), 'host-1');
      result.current.handleIncoming(
        { type: 'PLAY', currentTime: 50, senderId: 'host-1' },
        'host-1'
      );
    });

    const controller = makeController();
    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(50);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('applies a seek that arrives after the pending snapshot while keeping playback state', () => {
    const result = mountGuestWithoutController();

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
      result.current.handleIncoming(
        { type: 'SEEK', currentTime: 100, senderId: 'host-1' },
        'host-1'
      );
    });

    const controller = makeController();
    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(100);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('does not apply the previous video position after QUEUE_UPDATE selects another item', () => {
    const result = mountGuestWithoutController();
    const nextQueue: QueueItem[] = [
      { id: 'youtube:next1234567', platform: 'youtube', videoId: 'next1234567', addedBy: 'Host' },
    ];

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
    });
    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: nextQueue,
          currentId: nextQueue[0].id,
          currentTime: 0,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    const controller = makeController();
    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(0);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).not.toHaveBeenCalledWith(42);
  });

  it('discards a pending snapshot when QUEUE_UPDATE clears the current item', () => {
    const result = mountGuestWithoutController();

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
    });
    act(() => {
      result.current.handleIncoming(
        {
          type: 'QUEUE_UPDATE',
          queue: [],
          currentId: null,
          currentTime: 0,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    const controller = makeController();
    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
    });

    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('keeps snapshots pending while the published controller is not ready and applies only the latest', () => {
    const result = mountGuestWithoutController();
    const controller: PlayerController = {
      ...makeController(),
      isPositionReady: vi.fn(() => false),
    };

    act(() => {
      result.current.controllerRef.current = controller;
      result.current.handleIncoming(snapshot(true), 'host-1');
    });

    expect(controller.loadMedia).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'STATE_SNAPSHOT',
          platform: 'youtube',
          videoId: 'abc123def45',
          currentTime: 70,
          isPlaying: false,
          queue: QUEUE,
          currentId: QUEUE[0].id,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();

    act(() => {
      result.current.onControllerReady();
      result.current.onControllerReady();
    });

    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(70);
    expect(controller.pause).toHaveBeenCalledTimes(1);
    expect(controller.play).not.toHaveBeenCalled();
  });

  it('applies snapshots immediately once the controller has reported ready', () => {
    const result = mountGuestWithoutController();
    const controller: PlayerController = {
      ...makeController(),
      isPositionReady: vi.fn(() => false),
    };

    act(() => {
      result.current.controllerRef.current = controller;
      result.current.onControllerReady();
      result.current.handleIncoming(snapshot(true), 'host-1');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(42);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('keeps snapshots pending when the ready controller is replaced by a new instance', () => {
    const result = mountGuestWithoutController();
    const controllerA: PlayerController = {
      ...makeController(),
      isPositionReady: vi.fn(() => false),
    };
    const controllerB: PlayerController = {
      ...makeController(),
      isPositionReady: vi.fn(() => false),
    };

    act(() => {
      result.current.controllerRef.current = controllerA;
      result.current.onControllerReady();
    });

    act(() => {
      result.current.controllerRef.current = controllerB;
      result.current.handleIncoming(snapshot(true), 'host-1');
    });

    expect(controllerB.loadMedia).not.toHaveBeenCalled();
    expect(controllerB.seekTo).not.toHaveBeenCalled();
    expect(controllerB.play).not.toHaveBeenCalled();
    expect(controllerB.pause).not.toHaveBeenCalled();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'STATE_SNAPSHOT',
          platform: 'youtube',
          videoId: 'abc123def45',
          currentTime: 70,
          isPlaying: false,
          queue: QUEUE,
          currentId: QUEUE[0].id,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controllerB.seekTo).not.toHaveBeenCalled();
    expect(controllerB.play).not.toHaveBeenCalled();
    expect(controllerB.pause).not.toHaveBeenCalled();

    act(() => {
      result.current.onControllerReady();
    });

    expect(controllerB.seekTo).toHaveBeenCalledTimes(1);
    expect(controllerB.seekTo).toHaveBeenCalledWith(70);
    expect(controllerB.pause).toHaveBeenCalledTimes(1);
    expect(controllerB.play).not.toHaveBeenCalled();
    expect(controllerA.seekTo).not.toHaveBeenCalled();
    expect(controllerA.play).not.toHaveBeenCalled();
    expect(controllerA.pause).not.toHaveBeenCalled();
  });

  it('applies snapshots immediately for a controller without isPositionReady', () => {
    const controller = makeController();
    const result = mountGuest(controller);

    act(() => {
      result.current.handleIncoming(snapshot(true), 'host-1');
    });

    expect(controller.loadMedia).toHaveBeenCalledWith('abc123def45');
    expect(controller.seekTo).toHaveBeenCalledTimes(1);
    expect(controller.seekTo).toHaveBeenCalledWith(42);
    expect(controller.play).toHaveBeenCalledTimes(1);
    expect(controller.pause).not.toHaveBeenCalled();
  });
});

describe('useRoomSync · myId changes on transport switch', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('replaces the stale host entry when myId changes', () => {
    const { result, rerender } = renderHook(
      ({ myId }: { myId: string }) =>
        useRoomSync({
          isHost: true,
          myId,
          connected: true,
          myName: 'Host',
          broadcast: vi.fn(),
          sendTo: vi.fn(),
        }),
      { initialProps: { myId: 'peerjs-host' } }
    );

    act(() => {
      result.current.onGuestJoined('guest-1', 'Alice');
    });
    expect(
      result.current.participants.some((p) => p.peerId === 'peerjs-host')
    ).toBe(true);

    rerender({ myId: 'mqtt-host' });

    const hosts = result.current.participants.filter((p) => p.isHost);
    expect(hosts).toHaveLength(1);
    expect(hosts[0].peerId).toBe('mqtt-host');
    expect(
      result.current.participants.some((p) => p.peerId === 'peerjs-host')
    ).toBe(false);
    expect(
      result.current.participants.some(
        (p) => p.peerId === 'guest-1' && p.name === 'Alice'
      )
    ).toBe(true);
  });

  it('removes the old guest self and keeps other participants', () => {
    const { result, rerender } = renderHook(
      ({ myId }: { myId: string }) =>
        useRoomSync({
          isHost: false,
          myId,
          connected: true,
          myName: 'Guest',
          broadcast: vi.fn(),
          sendTo: vi.fn(),
        }),
      { initialProps: { myId: 'peerjs-guest' } }
    );

    act(() => {
      result.current.handleIncoming(
        {
          type: 'PARTICIPANTS',
          participants: [
            { peerId: 'peerjs-guest', name: 'Guest', isHost: false, role: 'Viewer' },
            { peerId: 'guest-alice', name: 'Alice', isHost: false, role: 'Viewer' },
            { peerId: 'host-1', name: 'Host (Host)', isHost: true, role: 'Host' },
          ],
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    rerender({ myId: 'mqtt-guest' });

    const selves = result.current.participants.filter(
      (p) => p.peerId === 'peerjs-guest' || p.peerId === 'mqtt-guest'
    );
    expect(selves).toHaveLength(1);
    expect(selves[0].peerId).toBe('mqtt-guest');
    expect(
      result.current.participants.some((p) => p.peerId === 'guest-alice')
    ).toBe(true);
    // The remote host entry is not the host client itself, so it survives.
    expect(
      result.current.participants.filter((p) => p.isHost)
    ).toHaveLength(1);
  });

  it('does not change participants when myId is unchanged', () => {
    const { result, rerender } = renderHook(
      ({ myId }: { myId: string }) =>
        useRoomSync({
          isHost: true,
          myId,
          connected: true,
          myName: 'Host',
          broadcast: vi.fn(),
          sendTo: vi.fn(),
        }),
      { initialProps: { myId: 'host-1' } }
    );

    act(() => {
      result.current.onGuestJoined('guest-1', 'Alice');
    });
    const before = result.current.participants;

    rerender({ myId: 'host-1' });

    expect(result.current.participants).toBe(before);
  });
});

describe('useRoomSync · NAME_UPDATE controller memory migration', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupController(controllerName: string) {
    const controller = makeController();
    const { result, broadcast } = mountHost(controller);
    act(() => {
      result.current.onGuestJoined('guest-1', controllerName);
    });
    act(() => {
      result.current.delegateController('guest-1', 'Controller');
    });
    return { result, broadcast };
  }

  it('restores Controller after the guest renames and reconnects', () => {
    const { result } = setupController('Alice');

    act(() => {
      result.current.handleIncoming(
        { type: 'NAME_UPDATE', peerId: 'guest-1', name: 'Bob', senderId: 'guest-1' },
        'guest-1'
      );
    });
    act(() => {
      result.current.onGuestLeft('guest-1');
    });
    act(() => {
      result.current.onGuestJoined('guest-1', 'Bob');
    });

    expect(
      result.current.participants.find((p) => p.peerId === 'guest-1')?.role
    ).toBe('Controller');
  });

  it('does not let a new guest inherit the old name after a Viewer demotion', () => {
    const { result } = setupController('Alice');

    act(() => {
      result.current.handleIncoming(
        { type: 'NAME_UPDATE', peerId: 'guest-1', name: 'Bob', senderId: 'guest-1' },
        'guest-1'
      );
    });
    act(() => {
      result.current.delegateController('guest-1', 'Viewer');
    });
    act(() => {
      result.current.onGuestJoined('guest-2', 'Alice');
    });

    expect(
      result.current.participants.find((p) => p.peerId === 'guest-2')?.role
    ).toBe('Viewer');
  });

  it('updates the displayed name and broadcasts participants once', () => {
    const { result, broadcast } = setupController('Alice');
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        { type: 'NAME_UPDATE', peerId: 'guest-1', name: 'Bob', senderId: 'guest-1' },
        'guest-1'
      );
    });

    expect(
      result.current.participants.find((p) => p.peerId === 'guest-1')?.name
    ).toBe('Bob');
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'PARTICIPANTS' })
    );
  });

  it('rejects a guest rename that matches the host base name', () => {
    const { result, broadcast } = mountHost(makeController());
    act(() => {
      result.current.onGuestJoined('guest-1', 'Alice');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        { type: 'NAME_UPDATE', peerId: 'guest-1', name: '  hOsT ', senderId: 'guest-1' },
        'guest-1'
      );
    });

    expect(
      result.current.participants.find((p) => p.peerId === 'guest-1')?.name
    ).toBe('Alice');
    expect(
      result.current.participants.find((p) => p.isHost)?.name
    ).toBe('Host (Host)');
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('rejects a host rename that matches another participant base name', () => {
    const { result, broadcast } = mountHost(makeController());
    act(() => {
      result.current.onGuestJoined('guest-1', 'Alice');
    });
    broadcast.mockClear();

    let accepted = true;
    act(() => {
      accepted = result.current.setMyNickname('  aLiCe ');
    });

    expect(accepted).toBe(false);
    expect(
      result.current.participants.find((p) => p.isHost)?.name
    ).toBe('Host (Host)');
    expect(
      result.current.participants.find((p) => p.peerId === 'guest-1')?.name
    ).toBe('Alice');
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('useRoomSync · guest rename duplicate rejection', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountGuestWithBroadcast() {
    const broadcast = vi.fn();
    const { result } = renderHook(() =>
      useRoomSync({
        isHost: false,
        myId: 'guest-1',
        connected: true,
        myName: 'Bob',
        broadcast,
        sendTo: vi.fn(),
        hostPeerId: 'host-1',
      })
    );
    act(() => {
      result.current.handleIncoming(
        {
          type: 'PARTICIPANTS',
          participants: [
            { peerId: 'host-1', name: 'Host (Host)', isHost: true, role: 'Host' },
            { peerId: 'guest-1', name: 'Bob', isHost: false, role: 'Viewer' },
            { peerId: 'guest-2', name: 'Alice', isHost: false, role: 'Viewer' },
          ],
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    broadcast.mockClear();
    return { result, broadcast };
  }

  it('rejects a rename matching a known participant without broadcasting', () => {
    const { result, broadcast } = mountGuestWithBroadcast();

    let accepted = true;
    act(() => {
      accepted = result.current.setMyNickname('  alice ');
    });

    expect(accepted).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();
    expect(
      result.current.participants.find((p) => p.peerId === 'guest-1')?.name
    ).toBe('Bob');
    expect(
      result.current.participants.find((p) => p.peerId === 'guest-2')?.name
    ).toBe('Alice');
  });

  it('broadcasts a unique rename request and keeps the roster authoritative', () => {
    const { result, broadcast } = mountGuestWithBroadcast();

    let accepted = false;
    act(() => {
      accepted = result.current.setMyNickname('  Carol ');
    });

    expect(accepted).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith({
      type: 'NAME_UPDATE',
      peerId: 'guest-1',
      name: 'Carol',
      senderId: 'guest-1',
    });
    expect(
      result.current.participants.find((p) => p.peerId === 'guest-1')?.name
    ).toBe('Bob');
  });
});


describe('useRoomSync · REQUEST_STATE reconnect recovery', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function messagesTo(sendTo: ReturnType<typeof vi.fn>, peerId: string): SyncMessage[] {
    return sendTo.mock.calls
      .filter((call) => call[0] === peerId)
      .map((call) => call[1] as SyncMessage);
  }

  it('replays the full participants list even without currentMedia', () => {
    const { result, broadcast, sendTo } = mountHost(makeController());
    act(() => {
      result.current.onGuestJoined('peer-a', 'Alice');
    });
    act(() => {
      result.current.onGuestJoined('peer-b', 'Bob');
    });
    sendTo.mockClear();
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'peer-a' },
        'peer-a'
      );
    });

    const messages = messagesTo(sendTo, 'peer-a');
    const participantsMsg = messages.find((m) => m.type === 'PARTICIPANTS');
    expect(participantsMsg?.type).toBe('PARTICIPANTS');
    if (participantsMsg?.type !== 'PARTICIPANTS') throw new Error('unreachable');
    expect(participantsMsg.participants).toHaveLength(3);
    expect(participantsMsg.participants.map((p) => p.peerId).sort()).toEqual([
      'host-1',
      'peer-a',
      'peer-b',
    ]);
    expect(messages.some((m) => m.type === 'STATE_SNAPSHOT')).toBe(false);
    const queueMsg = messages.find((m) => m.type === 'QUEUE_UPDATE');
    expect(queueMsg?.type).toBe('QUEUE_UPDATE');
    if (queueMsg?.type !== 'QUEUE_UPDATE') throw new Error('unreachable');
    expect(queueMsg.queue).toEqual([]);
    expect(queueMsg.currentId).toBeNull();
    expect(queueMsg.currentTime).toBe(0);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('replays drive mode and VC state to the requesting guest', () => {
    const { result, sendTo } = mountHost(makeController());
    act(() => {
      result.current.onGuestJoined('peer-a', 'Alice');
    });
    act(() => {
      result.current.onGuestJoined('peer-b', 'Bob');
    });
    act(() => {
      result.current.handleIncoming(
        { type: 'VC_PEER', peerId: 'peer-b', inVc: true, senderId: 'peer-b' },
        'peer-b'
      );
    });
    act(() => {
      result.current.setVcActive(true);
      result.current.setDriveMode(true);
      result.current.setDriveAudioOnly(true);
    });
    sendTo.mockClear();

    act(() => {
      result.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'peer-a' },
        'peer-a'
      );
    });

    const messages = messagesTo(sendTo, 'peer-a');
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'DRIVE_MODE',
        enabled: true,
        audioOnly: true,
      })
    );
    expect(messages).toContainEqual(
      expect.objectContaining({ type: 'VC_STATE', active: true })
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'VC_PEER',
        peerId: 'peer-b',
        inVc: true,
      })
    );
    expect(messages.some((m) => m.type === 'PARTICIPANTS')).toBe(true);
  });

  it('restores the host and other guests in the requesting guest participants', () => {
    const { result: host, sendTo } = mountHost(makeController());
    act(() => {
      host.current.onGuestJoined('guest-1', 'Guest');
    });
    act(() => {
      host.current.onGuestJoined('peer-a', 'Alice');
    });
    act(() => {
      host.current.onGuestJoined('peer-b', 'Bob');
    });
    sendTo.mockClear();

    act(() => {
      host.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'guest-1' },
        'guest-1'
      );
    });

    const guest = mountGuest(makeController());
    act(() => {
      for (const call of sendTo.mock.calls) {
        if (call[0] !== 'guest-1') continue;
        guest.current.handleIncoming(call[1] as SyncMessage, 'host-1');
      }
    });

    const peerIds = guest.current.participants.map((p) => p.peerId).sort();
    expect(peerIds).toEqual(['guest-1', 'host-1', 'peer-a', 'peer-b']);
  });

  it('answers a verified participant request on the transport peer', () => {
    const { result, sendTo } = mountHost(makeController());
    act(() => {
      result.current.onGuestJoined('guest-1', 'Guest');
    });
    seedQueue(result, ['abc123def45']);
    sendTo.mockClear();

    act(() => {
      result.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'guest-1' },
        'guest-1'
      );
    });

    const messages = messagesTo(sendTo, 'guest-1');
    expect(messages.some((m) => m.type === 'PARTICIPANTS')).toBe(true);
    expect(messages.some((m) => m.type === 'STATE_SNAPSHOT')).toBe(true);
    expect(messages.some((m) => m.type === 'QUEUE_UPDATE')).toBe(false);
    expect(sendTo.mock.calls.every((call) => call[0] === 'guest-1')).toBe(true);
  });

  it('overwrites stale guest state when the host no longer has current media', () => {
    const { result: host, sendTo } = mountHost(makeController());
    act(() => {
      host.current.onGuestJoined('guest-1', 'Guest');
    });
    seedQueue(host, ['abc123def45']);

    const guestController = makeController();
    const guest = mountGuest(guestController);
    act(() => {
      guest.current.handleIncoming(snapshot(false), 'host-1');
    });
    expect(guest.current.queue).toHaveLength(1);
    expect(guest.current.currentId).toBe(QUEUE[0].id);

    act(() => {
      host.current.removeFromQueue(QUEUE[0].id);
    });
    expect(host.current.queue).toEqual([]);
    expect(host.current.currentId).toBeNull();

    sendTo.mockClear();
    act(() => {
      host.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'guest-1' },
        'guest-1'
      );
    });

    const messages = messagesTo(sendTo, 'guest-1');
    expect(messages.some((m) => m.type === 'STATE_SNAPSHOT')).toBe(false);
    const queueMsg = messages.find((m) => m.type === 'QUEUE_UPDATE');
    expect(queueMsg?.type).toBe('QUEUE_UPDATE');
    if (queueMsg?.type !== 'QUEUE_UPDATE') throw new Error('unreachable');
    expect(queueMsg.queue).toEqual([]);
    expect(queueMsg.currentId).toBeNull();
    expect(queueMsg.currentTime).toBe(0);

    vi.mocked(guestController.pause).mockClear();
    vi.mocked(guestController.play).mockClear();
    act(() => {
      for (const message of messages) {
        guest.current.handleIncoming(message, 'host-1');
      }
    });

    expect(guest.current.queue).toEqual([]);
    expect(guest.current.currentId).toBeNull();
    expect(guest.current.isPlaying).toBe(false);
    expect(guestController.pause).toHaveBeenCalledTimes(1);
    expect(guestController.play).not.toHaveBeenCalled();
  });

  it('rejects a request whose claimed sender differs from the transport peer', () => {
    const controller = makeController();
    const { result, broadcast, sendTo } = mountHost(controller);
    act(() => {
      result.current.onGuestJoined('guest-1', 'Guest');
    });
    seedQueue(result, ['abc123def45']);
    sendTo.mockClear();
    broadcast.mockClear();
    vi.mocked(controller.loadMedia).mockClear();
    vi.mocked(controller.play).mockClear();
    vi.mocked(controller.pause).mockClear();
    vi.mocked(controller.seekTo).mockClear();
    const beforeQueue = result.current.queue;
    const beforeCurrentId = result.current.currentId;
    const beforePlaying = result.current.isPlaying;

    act(() => {
      result.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'stranger-1' },
        'guest-1'
      );
    });

    expect(sendTo).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(result.current.queue).toBe(beforeQueue);
    expect(result.current.currentId).toBe(beforeCurrentId);
    expect(result.current.isPlaying).toBe(beforePlaying);
    expect(controller.loadMedia).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();
    expect(controller.seekTo).not.toHaveBeenCalled();
  });

  it('rejects a request from a peer that is not in the participant list', () => {
    const { result, broadcast, sendTo } = mountHost(makeController());
    act(() => {
      result.current.onGuestJoined('guest-1', 'Guest');
    });
    seedQueue(result, ['abc123def45']);
    sendTo.mockClear();
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'stranger-1' },
        'stranger-1'
      );
    });

    expect(sendTo).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(
      result.current.participants.some((p) => p.peerId === 'stranger-1')
    ).toBe(false);
  });

  it('ignores REQUEST_STATE on a guest', () => {
    const sendTo = vi.fn();
    const { result } = renderHook(() =>
      useRoomSync({
        isHost: false,
        myId: 'guest-1',
        connected: true,
        myName: 'Guest',
        broadcast: vi.fn(),
        sendTo,
      })
    );
    sendTo.mockClear();

    act(() => {
      result.current.handleIncoming(
        { type: 'REQUEST_STATE', senderId: 'peer-a' },
        'peer-a'
      );
    });

    expect(sendTo).not.toHaveBeenCalled();
  });
});

describe('useRoomSync · host guest-command relay', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountHostWithRelay(relayGuestCommands?: boolean) {
    const controller = makeController();
    const broadcast = vi.fn();
    const sendTo = vi.fn();
    const { result } = renderHook(() =>
      useRoomSync({
        isHost: true,
        myId: 'host-1',
        connected: true,
        myName: 'Host',
        broadcast,
        sendTo,
        ...(relayGuestCommands === undefined ? {} : { relayGuestCommands }),
      })
    );
    result.current.controllerRef.current = controller;
    return { result, broadcast, controller };
  }

  const guestSeek: SyncMessage = {
    type: 'SEEK',
    currentTime: 12,
    senderId: 'guest-1',
  };
  const guestRestart: SyncMessage = {
    type: 'QUEUE_UPDATE',
    queue: QUEUE,
    currentId: QUEUE[0].id,
    currentTime: 0,
    restart: true,
    senderId: 'guest-1',
  };
  const guestChat: SyncMessage = {
    type: 'CHAT_MESSAGE',
    peerId: 'guest-1',
    name: 'Guest',
    text: 'hello',
    timestamp: 1,
    senderId: 'guest-1',
  };

  it('does not re-broadcast guest playback/chat commands when relayGuestCommands is false', () => {
    const { result, broadcast } = mountHostWithRelay(false);

    act(() => {
      result.current.handleIncoming(guestSeek, 'guest-1');
      result.current.handleIncoming(guestChat, 'guest-1');
    });

    expect(broadcast).not.toHaveBeenCalled();

    // Queue changes are authoritative room state: the host must relay them as
    // itself even on a bus, otherwise guests reject the guest-attributed
    // original publish after the host-permission check.
    act(() => {
      result.current.handleIncoming(guestRestart, 'guest-1');
    });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenLastCalledWith({
      ...guestRestart,
      senderId: 'host-1',
      relayedFrom: 'guest-1',
    });
  });

  it('re-broadcasts each guest command exactly once when relayGuestCommands is true', () => {
    const { result, broadcast } = mountHostWithRelay(true);

    act(() => {
      result.current.handleIncoming(guestSeek, 'guest-1');
    });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenLastCalledWith(guestSeek);

    act(() => {
      result.current.handleIncoming(guestRestart, 'guest-1');
    });
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenLastCalledWith({
      ...guestRestart,
      senderId: 'host-1',
      relayedFrom: 'guest-1',
    });

    // Chat attribution requires the sender to be a known participant.
    act(() => {
      result.current.onGuestJoined('guest-1', 'Guest');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(guestChat, 'guest-1');
    });
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenLastCalledWith(guestChat);
  });

  it('defaults to star relaying when relayGuestCommands is omitted', () => {
    const { result, broadcast } = mountHostWithRelay();

    act(() => {
      result.current.handleIncoming(guestSeek, 'guest-1');
    });

    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(guestSeek);
  });
});

describe('useRoomSync · onGuestJoined name guard', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('falls back to a Guest- name instead of throwing on non-string input', () => {
    const { result } = mountHost(makeController());

    const cases: Array<[string, unknown]> = [
      ['alpha-1', 123],
      ['bravo-2', {}],
      ['charlie-3', '   '],
    ];
    for (const [peerId, name] of cases) {
      act(() => {
        result.current.onGuestJoined(peerId, name as string);
      });
    }

    for (const [peerId] of cases) {
      const guest = result.current.participants.find((p) => p.peerId === peerId);
      expect(guest).toBeDefined();
      expect(guest!.name.startsWith('Guest-')).toBe(true);
    }
  });

  it('keeps normal string names unchanged', () => {
    const { result } = mountHost(makeController());

    act(() => {
      result.current.onGuestJoined('peer-a', 'Alice');
    });

    expect(
      result.current.participants.find((p) => p.peerId === 'peer-a')?.name
    ).toBe('Alice');
  });
});
