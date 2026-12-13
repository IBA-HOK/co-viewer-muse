/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { useRoomSync } from './useRoomSync';
import {
  useNiconicoPlayer,
  type UseNiconicoPlayerResult,
} from './useNiconicoPlayer';
import type { PlayerController, SyncMessage } from '../types';

function makeController(isPlaying: boolean): PlayerController {
  return {
    loadMedia: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    seekTo: vi.fn(),
    getCurrentTime: vi.fn(() => 12),
    getIsPlaying: vi.fn(() => isPlaying),
  };
}

function mountHost(
  controller: PlayerController,
  shouldEmitSyncPing: () => boolean
) {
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
      shouldEmitSyncPing,
    })
  );
  result.current.controllerRef.current = controller;
  return { result, broadcast };
}

function mountHostWithoutController(shouldEmitSyncPing: () => boolean) {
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
      shouldEmitSyncPing,
    })
  );
  return { result, broadcast };
}

function syncPings(broadcast: ReturnType<typeof vi.fn>): SyncMessage[] {
  return broadcast.mock.calls
    .map((call) => call[0] as SyncMessage)
    .filter((msg) => msg.type === 'SYNC_PING');
}

describe('useRoomSync · SYNC_PING emit gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not broadcast periodic SYNC_PING while shouldEmitSyncPing is false', () => {
    const controller = makeController(false);
    const { broadcast } = mountHost(controller, () => false);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(syncPings(broadcast)).toHaveLength(0);
  });

  it('broadcasts SYNC_PING with the controller isPlaying when allowed', () => {
    const controller = makeController(true);
    const { broadcast } = mountHost(controller, () => true);

    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    const pings = syncPings(broadcast);
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatchObject({
      type: 'SYNC_PING',
      currentTime: 12,
      isPlaying: true,
    });
  });

  it('marks the ping as buffering while the host controller rebuffers', () => {
    const controller: PlayerController = {
      ...makeController(true),
      isBuffering: vi.fn(() => true),
    };
    const { broadcast } = mountHost(controller, () => true);

    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    const pings = syncPings(broadcast);
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatchObject({
      type: 'SYNC_PING',
      currentTime: 12,
      isPlaying: true,
      buffering: true,
    });
  });

  it('stops sending once the gate turns false and resumes when it turns true', () => {
    let gate = true;
    const controller = makeController(true);
    const { broadcast } = mountHost(controller, () => gate);

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(syncPings(broadcast)).toHaveLength(1);

    gate = false;
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(syncPings(broadcast)).toHaveLength(1);

    gate = true;
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(syncPings(broadcast)).toHaveLength(2);
  });

  it('suppresses the immediate ping emitted by a host media change', () => {
    const controller = makeController(true);
    const { result, broadcast } = mountHost(controller, () => false);

    act(() => {
      result.current.localLoadMedia('youtube', 'abc123def45');
    });

    expect(syncPings(broadcast)).toHaveLength(0);
  });

  it('does not broadcast SYNC_PING on a media change before the controller is mounted', () => {
    const { result, broadcast } = mountHostWithoutController(() => true);

    act(() => {
      result.current.localLoadMedia('youtube', 'abc123def45');
    });

    expect(syncPings(broadcast)).toHaveLength(0);
    expect(
      broadcast.mock.calls.some(
        (call) => (call[0] as SyncMessage).type === 'QUEUE_UPDATE'
      )
    ).toBe(true);
  });

  it('does not broadcast periodic SYNC_PING while the controller is null', () => {
    const { broadcast } = mountHostWithoutController(() => true);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(syncPings(broadcast)).toHaveLength(0);
  });

  it('broadcasts the mounted controller state once the periodic ping fires', () => {
    const { result, broadcast } = mountHostWithoutController(() => true);

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(syncPings(broadcast)).toHaveLength(0);

    result.current.controllerRef.current = makeController(true);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    const pings = syncPings(broadcast);
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatchObject({
      type: 'SYNC_PING',
      currentTime: 12,
      isPlaying: true,
    });
  });
});

/**
 * End-to-end check for issue #76: the host's Niconico adapter must keep
 * `getIsPlaying()` true while the embed rebuffers, so the periodic SYNC_PING
 * never flips guests to "paused" during a host rebuffer.
 */
describe('useRoomSync · SYNC_PING with the Niconico player buffering', () => {
  const NICO_ORIGIN = 'https://embed.nicovideo.jp';
  const STATUS = { BUFFERING: 1, PLAYING: 2 } as const;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps broadcasting isPlaying: true while the host Niconico player rebuffers', () => {
    const broadcast = vi.fn();
    const sendTo = vi.fn();
    let nico: UseNiconicoPlayerResult | null = null;

    function Harness() {
      const nicoPlayer = useNiconicoPlayer({
        isRemoteSyncingRef: { current: false },
        onLocalEvent: vi.fn(),
      });
      const sync = useRoomSync({
        isHost: true,
        myId: 'host-1',
        connected: true,
        myName: 'Host',
        broadcast,
        sendTo,
        shouldEmitSyncPing: () => true,
      });
      sync.controllerRef.current = nicoPlayer;
      nico = nicoPlayer;
      return createElement('div', { ref: nicoPlayer.containerRef });
    }

    const view = render(createElement(Harness));
    act(() => nico!.loadMedia('sm9'));

    const iframe = view.container.querySelector('iframe');
    if (!iframe) throw new Error('niconico iframe not mounted');
    const playerId = new URL(iframe.src).searchParams.get('playerId');
    if (!playerId) throw new Error('playerId missing from embed URL');

    const emitPlayerStatus = (playerStatus: number) => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: NICO_ORIGIN,
            data: {
              sourceConnectorType: 0,
              playerId,
              eventName: 'playerStatusChange',
              data: { playerStatus },
            },
          })
        );
      });
    };

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: NICO_ORIGIN,
          data: {
            sourceConnectorType: 0,
            playerId,
            eventName: 'loadComplete',
          },
        })
      );
    });

    emitPlayerStatus(STATUS.PLAYING);
    emitPlayerStatus(STATUS.BUFFERING);
    expect(nico!.getIsPlaying()).toBe(true);
    expect(nico!.isBuffering()).toBe(true);

    broadcast.mockClear();
    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    const pings = syncPings(broadcast);
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatchObject({
      type: 'SYNC_PING',
      isPlaying: true,
      buffering: true,
    });
  });
});

describe('useRoomSync · SYNC_PING media identity', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('broadcasts the current media identity with periodic host pings', () => {
    const controller = makeController(true);
    const { result, broadcast } = mountHost(controller, () => true);

    act(() => {
      result.current.localLoadMedia('youtube', 'abc123def45');
    });
    broadcast.mockClear();

    act(() => {
      vi.advanceTimersByTime(3_000);
    });

    const pings = syncPings(broadcast);
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatchObject({
      type: 'SYNC_PING',
      platform: 'youtube',
      videoId: 'abc123def45',
      currentTime: 12,
      isPlaying: true,
    });
  });

  it('does not broadcast a host ping while YouTube has no confirmed position', () => {
    let positionReady = false;
    const controller: PlayerController = {
      ...makeController(true),
      isPositionReady: vi.fn(() => positionReady),
    };
    const { result, broadcast } = mountHost(controller, () => true);

    act(() => {
      result.current.localLoadMedia('youtube', 'abc123def45');
    });
    broadcast.mockClear();

    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(syncPings(broadcast)).toHaveLength(0);

    positionReady = true;
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    const pings = syncPings(broadcast);
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatchObject({
      platform: 'youtube',
      videoId: 'abc123def45',
    });
  });

  it.each(['niconico', 'local'] as const)(
    'does not broadcast a host ping while a %s controller has no confirmed position',
    (platform) => {
      let positionReady = false;
      const controller: PlayerController = {
        ...makeController(false),
        isPositionReady: vi.fn(() => positionReady),
        isBuffering: vi.fn(() => true),
        getCurrentTime: vi.fn(() => 0),
        getIsPlaying: vi.fn(() => false),
      };
      const { result, broadcast } = mountHost(controller, () => true);

      act(() => {
        result.current.localLoadMedia(
          platform,
          platform === 'niconico' ? 'sm9' : 'local-id-1'
        );
      });
      broadcast.mockClear();

      act(() => {
        vi.advanceTimersByTime(6_000);
      });
      expect(syncPings(broadcast)).toHaveLength(0);

      positionReady = true;
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      const pings = syncPings(broadcast);
      expect(pings).toHaveLength(1);
      expect(pings[0]).toMatchObject({
        platform,
        buffering: true,
      });
    }
  );

  function mountGuest(controller: PlayerController) {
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

  function selectFirstVideo(result: ReturnType<typeof mountGuest>['result']) {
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
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    // Leave the post-load settle window so a valid ping can correct.
    act(() => {
      vi.advanceTimersByTime(6_001);
    });
  }

  it('ignores a ping for a different videoId instead of seeking or pausing', () => {
    const controller = makeController(true);
    const { result } = mountGuest(controller);
    selectFirstVideo(result);
    vi.clearAllMocks();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'SYNC_PING',
          platform: 'youtube',
          videoId: 'second00001',
          currentTime: 30,
          isPlaying: false,
          sentAt: Date.now(),
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(controller.play).not.toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('still applies a legacy ping without a media identifier', () => {
    const controller = makeController(true);
    const { result } = mountGuest(controller);
    selectFirstVideo(result);
    vi.clearAllMocks();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'SYNC_PING',
          currentTime: 30,
          isPlaying: true,
          sentAt: Date.now(),
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controller.seekTo).toHaveBeenCalledWith(30);
    expect(controller.play).toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('applies a ping that matches the current video identity', () => {
    const controller = makeController(true);
    const { result } = mountGuest(controller);
    selectFirstVideo(result);
    vi.clearAllMocks();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'SYNC_PING',
          platform: 'youtube',
          videoId: 'first000001',
          currentTime: 30,
          isPlaying: true,
          sentAt: Date.now(),
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(controller.seekTo).toHaveBeenCalledWith(30);
    expect(controller.play).toHaveBeenCalled();
    expect(controller.pause).not.toHaveBeenCalled();
  });

  it('defers a manual resync while the host ping is buffering', () => {
    const controller: PlayerController = {
      ...makeController(true),
      getCurrentTime: vi.fn(() => 50),
    };
    const { result } = mountGuest(controller);
    selectFirstVideo(result);
    vi.clearAllMocks();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'SYNC_PING',
          platform: 'youtube',
          videoId: 'first000001',
          currentTime: 50,
          isPlaying: true,
          sentAt: Date.now(),
          buffering: true,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    act(() => {
      vi.advanceTimersByTime(8_000);
      result.current.resyncNow();
    });
    // No seek to the frozen 50s + 8s prediction; wait for the host to recover.
    expect(controller.seekTo).not.toHaveBeenCalled();
    expect(result.current.syncResyncing).toBe(true);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'SYNC_PING',
          platform: 'youtube',
          videoId: 'first000001',
          currentTime: 51,
          isPlaying: true,
          sentAt: Date.now(),
          buffering: false,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    expect(controller.seekTo).toHaveBeenCalledWith(51);
    expect(result.current.syncResyncing).toBe(false);
  });
});
