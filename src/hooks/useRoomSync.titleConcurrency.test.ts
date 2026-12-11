/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../titleFetcher', () => ({ fetchTitle: vi.fn() }));

import { fetchTitle } from '../titleFetcher';
import {
  TITLE_FETCH_CONCURRENCY,
  useRoomSync,
} from './useRoomSync';
import type { QueueItem, SyncMessage } from '../types';

const ITEM_COUNT = 12;

function makeItems(count = ITEM_COUNT): QueueItem[] {
  return Array.from({ length: count }, (_, index) => {
    const videoId = `vid${String(index).padStart(8, '0')}`;
    return {
      id: `youtube:${videoId}`,
      platform: 'youtube',
      videoId,
      addedBy: 'Host',
    };
  });
}

function mountGuest() {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const rendered = renderHook(() =>
    useRoomSync({
      isHost: false,
      myId: 'guest-1',
      connected: true,
      myName: 'Guest',
      broadcast,
      sendTo,
    })
  );
  return { ...rendered, broadcast, sendTo };
}

function queueUpdate(queue: QueueItem[]): SyncMessage {
  return {
    type: 'QUEUE_UPDATE',
    queue,
    currentId: queue[0]?.id ?? null,
    currentTime: 0,
    senderId: 'host-1',
  };
}

async function applyQueue(
  result: ReturnType<typeof mountGuest>['result'],
  queue: QueueItem[]
) {
  await act(async () => {
    result.current.handleIncoming(queueUpdate(queue), 'host-1');
  });
}

interface TitleCall {
  platform: string;
  videoId: string;
  signal?: AbortSignal;
  resolve: (title: string | null) => void;
}

function mockDeferredTitles(): TitleCall[] {
  const calls: TitleCall[] = [];
  vi.mocked(fetchTitle).mockImplementation(
    (platform, videoId, signal) =>
      new Promise((resolve) => {
        calls.push({ platform, videoId, signal, resolve });
      })
  );
  return calls;
}

async function resolveCall(call: TitleCall, title: string | null) {
  await act(async () => {
    call.resolve(title);
  });
}

beforeEach(() => {
  vi.mocked(fetchTitle).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useRoomSync · title fetch concurrency', () => {
  it('starts at most TITLE_FETCH_CONCURRENCY requests for a large queue and fills in the rest', async () => {
    const calls = mockDeferredTitles();
    const { result } = mountGuest();
    const items = makeItems();

    await applyQueue(result, items);

    expect(fetchTitle).toHaveBeenCalledTimes(TITLE_FETCH_CONCURRENCY);
    expect(TITLE_FETCH_CONCURRENCY).toBeLessThan(ITEM_COUNT);

    // Each completion frees exactly one slot, so the next item starts.
    for (let index = 0; index < ITEM_COUNT; index += 1) {
      expect(fetchTitle).toHaveBeenCalledTimes(
        Math.min(index + TITLE_FETCH_CONCURRENCY, ITEM_COUNT)
      );
      await resolveCall(calls[index], `Title ${calls[index].videoId}`);
    }

    expect(fetchTitle).toHaveBeenCalledTimes(ITEM_COUNT);
    for (const item of items) {
      expect(result.current.titles[item.id]).toBe(`Title ${item.videoId}`);
    }
  });

  it('never starts a pending item removed from the queue and aborts one in flight', async () => {
    const calls = mockDeferredTitles();
    const { result } = mountGuest();
    const items = makeItems();

    await applyQueue(result, items);
    expect(calls).toHaveLength(TITLE_FETCH_CONCURRENCY);
    expect(calls[1].videoId).toBe(items[1].videoId);

    const inFlight = calls[1];
    const pending = items[10];
    const nextQueue = items.filter(
      (item) => item !== pending && item.videoId !== inFlight.videoId
    );

    await applyQueue(result, nextQueue);

    expect(result.current.queue).toHaveLength(nextQueue.length);
    expect(calls).toHaveLength(TITLE_FETCH_CONCURRENCY + 1);
    expect(inFlight.signal?.aborted).toBe(true);

    // Draining the remaining queue must not fetch the removed pending item.
    let cursor = 0;
    while (cursor < calls.length) {
      const call = calls[cursor];
      expect(call.videoId).not.toBe(pending.videoId);
      await resolveCall(call, `Title ${call.videoId}`);
      cursor += 1;
    }

    expect(fetchTitle).not.toHaveBeenCalledWith(
      'youtube',
      pending.videoId,
      expect.anything()
    );
    for (const item of nextQueue) {
      expect(result.current.titles[item.id]).toBe(`Title ${item.videoId}`);
    }
  });

  it('does not start waiting requests after unmount', async () => {
    const calls = mockDeferredTitles();
    const { result, unmount } = mountGuest();

    await applyQueue(result, makeItems());
    expect(calls).toHaveLength(TITLE_FETCH_CONCURRENCY);

    unmount();

    for (const call of calls) {
      expect(call.signal?.aborted).toBe(true);
    }

    await resolveCall(calls[0], 'late title');
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchTitle).toHaveBeenCalledTimes(TITLE_FETCH_CONCURRENCY);
  });

  it('retries a failed title three times and never fetches it again', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchTitle).mockResolvedValue(null);
    const { result } = mountGuest();
    const [item] = makeItems(1);

    await applyQueue(result, [item]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchTitle).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchTitle).toHaveBeenCalledTimes(2);

    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchTitle).toHaveBeenCalledTimes(3);
    expect(result.current.titles[item.id]).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchTitle).toHaveBeenCalledTimes(3);
  });
});
