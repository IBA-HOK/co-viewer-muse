/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useFileTransfer, type CurrentLocalFile } from './useFileTransfer';
import { computeLocalMediaIntegrity } from '../localFile';
import type { TransportFileChannel } from '../transport/types';
import type { LocalMediaMeta } from '../types';

type Listener = (event: {
  kind: 'open' | 'close' | 'data';
  peerId: string;
  data?: unknown;
}) => void;

interface FakeChannel extends TransportFileChannel {
  delivered: unknown[];
}

/** In-memory host<->guest pair of the dedicated file DataConnection. */
function createChannelPair(): {
  host: FakeChannel;
  guest: FakeChannel;
  connect: () => void;
} {
  const listeners = { host: new Set<Listener>(), guest: new Set<Listener>() };
  const delivered: unknown[] = [];
  const emit = (side: 'host' | 'guest', event: Parameters<Listener>[0]) => {
    for (const listener of [...listeners[side]]) listener(event);
  };
  let connected = false;
  const make = (side: 'host' | 'guest'): FakeChannel => {
    const other = side === 'host' ? 'guest' : 'host';
    const senderId = side === 'host' ? 'host-1' : 'guest-1';
    return {
      delivered,
      open() {
        if (connected) return;
        connected = true;
        queueMicrotask(() => {
          emit('host', { kind: 'open', peerId: 'guest-1' });
          emit('guest', { kind: 'open', peerId: 'host-1' });
        });
      },
      send(_peerId: string, data: unknown) {
        if (!connected) return false;
        delivered.push(data);
        queueMicrotask(() => {
          emit(other, { kind: 'data', peerId: senderId, data });
        });
        return true;
      },
      close() {
        connected = false;
        emit(side, { kind: 'close', peerId: senderId });
      },
      isOpen() {
        return connected;
      },
      bufferedAmount() {
        return 0;
      },
      subscribe(callback: Listener) {
        listeners[side].add(callback);
        return () => listeners[side].delete(callback);
      },
    };
  };
  return {
    host: make('host'),
    guest: make('guest'),
    connect: () => {
      if (connected) return;
      connected = true;
      emit('host', { kind: 'open', peerId: 'guest-1' });
      emit('guest', { kind: 'open', peerId: 'host-1' });
    },
  };
}

async function makeLocalFile(
  name: string,
  size: number
): Promise<{ file: File; meta: LocalMediaMeta }> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 13 + 7) % 251;
  const file = new File([bytes], name, { type: 'video/mp4' });
  const integrity = await computeLocalMediaIntegrity(file);
  return {
    file,
    meta: {
      fileName: name,
      sizeBytes: file.size,
      durationSec: 60,
      mimeType: 'video/mp4',
      integrity,
    },
  };
}

function hostOptions(
  currentLocal: CurrentLocalFile | null,
  prefetchLocal: CurrentLocalFile | null,
  channel: FakeChannel,
  onFileReceived: ReturnType<typeof vi.fn>,
  prefetchChunkDelayMs = 40
) {
  return {
    enabled: true,
    isHost: true,
    myId: 'host-1',
    hostPeerId: 'host-1',
    peers: ['guest-1'],
    currentLocal,
    prefetchLocal,
    activeVideoId: null,
    hasLocalFile: () => false,
    channel,
    onFileReceived,
    maxBytes: 8 * 1024 * 1024,
    prefetchChunkDelayMs,
  };
}

function guestOptions(
  activeVideoId: string | null,
  prefetchVideoId: string | null,
  channel: FakeChannel,
  onFileReceived: ReturnType<typeof vi.fn>
) {
  return {
    enabled: true,
    isHost: false,
    myId: 'guest-1',
    hostPeerId: 'host-1',
    peers: [],
    currentLocal: null,
    prefetchLocal: null,
    activeVideoId,
    prefetchVideoId,
    hasLocalFile: () => false,
    channel,
    onFileReceived,
    maxBytes: 8 * 1024 * 1024,
  };
}

describe('useFileTransfer background prefetch (#82)', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prefetches the next item during playback and starts it immediately when it becomes current', async () => {
    const a = await makeLocalFile('a.mp4', 40_000);
    const b = await makeLocalFile('b.mp4', 400_000);
    const currentA: CurrentLocalFile = {
      videoId: 'local-aaaaaaaa',
      file: a.file,
      meta: a.meta,
    };
    const nextB: CurrentLocalFile = {
      videoId: 'local-bbbbbbbb',
      file: b.file,
      meta: b.meta,
    };
    const channels = createChannelPair();
    const received = new Map<string, File>();
    const onFileReceived = vi.fn((videoId: string, file: File) => {
      received.set(videoId, file);
    });

    const host = renderHook(
      (props: { current: CurrentLocalFile; prefetch: CurrentLocalFile | null }) =>
        useFileTransfer(
          hostOptions(
            props.current,
            props.prefetch,
            channels.host,
            onFileReceived
          )
        ),
      { initialProps: { current: currentA, prefetch: nextB } }
    );

    const guest = renderHook(
      (props: { active: string | null; prefetch: string | null }) =>
        useFileTransfer(
          guestOptions(
            props.active,
            props.prefetch,
            channels.guest,
            onFileReceived
          )
        ),
      {
        initialProps: {
          active: 'local-aaaaaaaa',
          prefetch: 'local-bbbbbbbb',
        },
      }
    );

    act(() => channels.connect());

    await waitFor(
      () => {
        expect(received.has('local-aaaaaaaa')).toBe(true);
        expect(received.has('local-bbbbbbbb')).toBe(true);
      },
      { timeout: 15000 }
    );

    // The future item was assembled and verified in the background, while A
    // was still the active item, so it can start immediately.
    expect(received.get('local-bbbbbbbb')?.size).toBe(b.file.size);
    expect(guest.result.current.prefetchStatus.phase).toBe('ready');

    // Promote B to current: no second transfer is needed, the status becomes
    // ready immediately and the file bytes are already present.
    act(() => {
      guest.rerender({ active: 'local-bbbbbbbb', prefetch: null });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('ready');
    });
    expect(
      onFileReceived.mock.calls.filter(
        ([videoId]) => videoId === 'local-bbbbbbbb'
      )
    ).toHaveLength(1);

    act(() => {
      host.rerender({ current: nextB, prefetch: null });
    });
    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 25000);

  it('cancels a prefetch that is no longer needed (removed / changed next item)', async () => {
    const a = await makeLocalFile('a.mp4', 40_000);
    const b = await makeLocalFile('b.mp4', 2_000_000);
    const currentA: CurrentLocalFile = {
      videoId: 'local-aaaaaaaa',
      file: a.file,
      meta: a.meta,
    };
    const nextB: CurrentLocalFile = {
      videoId: 'local-bbbbbbbb',
      file: b.file,
      meta: b.meta,
    };
    const channels = createChannelPair();
    const onFileReceived = vi.fn();

    const host = renderHook(
      (props: { current: CurrentLocalFile; prefetch: CurrentLocalFile | null }) =>
        useFileTransfer(
          hostOptions(
            props.current,
            props.prefetch,
            channels.host,
            onFileReceived
          )
        ),
      { initialProps: { current: currentA, prefetch: nextB } }
    );
    const guest = renderHook(
      (props: { active: string | null; prefetch: string | null }) =>
        useFileTransfer(
          guestOptions(
            props.active,
            props.prefetch,
            channels.guest,
            onFileReceived
          )
        ),
      {
        initialProps: {
          active: 'local-aaaaaaaa',
          prefetch: 'local-bbbbbbbb',
        },
      }
    );

    act(() => channels.connect());

    // Wait until the prefetch offer was actually accepted and started.
    await waitFor(
      () => {
        expect(
          channels.host.delivered.some(
            (message) =>
              typeof message === 'object' &&
              message !== null &&
              (message as { type?: string }).type === 'FILE_ACCEPT'
          )
        ).toBe(true);
      },
      { timeout: 10000 }
    );

    act(() => {
      host.rerender({ current: currentA, prefetch: null });
      guest.rerender({ active: 'local-aaaaaaaa', prefetch: null });
    });

    await waitFor(() => {
      expect(
        channels.host.delivered.some(
          (message) =>
            typeof message === 'object' &&
            message !== null &&
            (message as { type?: string }).type === 'FILE_CANCEL' &&
            (message as { reason?: string }).reason === 'queue-changed'
        )
      ).toBe(true);
    });

    // Give any in-flight chunks time to arrive before asserting the prefetch
    // was not completed.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(onFileReceived).not.toHaveBeenCalledWith(
      'local-bbbbbbbb',
      expect.anything(),
      expect.anything()
    );

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 20000);

  it('distributes every queued local item in the background, not just the next one', async () => {
    const a = await makeLocalFile('a.mp4', 40_000);
    const b = await makeLocalFile('b.mp4', 60_000);
    const c = await makeLocalFile('c.mp4', 80_000);
    const currentA: CurrentLocalFile = {
      videoId: 'local-aaaaaaaa',
      file: a.file,
      meta: a.meta,
    };
    const nextB: CurrentLocalFile = {
      videoId: 'local-bbbbbbbb',
      file: b.file,
      meta: b.meta,
    };
    const laterC: CurrentLocalFile = {
      videoId: 'local-cccccccc',
      file: c.file,
      meta: c.meta,
    };
    const channels = createChannelPair();
    const received = new Map<string, File>();
    const onFileReceived = vi.fn((videoId: string, file: File) => {
      received.set(videoId, file);
    });

    const host = renderHook(() =>
      useFileTransfer({
        ...hostOptions(currentA, nextB, channels.host, onFileReceived, 0),
        queuedLocals: [currentA, nextB, laterC],
      })
    );
    const guest = renderHook(() =>
      useFileTransfer({
        ...guestOptions(
          'local-aaaaaaaa',
          'local-bbbbbbbb',
          channels.guest,
          onFileReceived
        ),
        queuedVideoIds: [
          'local-aaaaaaaa',
          'local-bbbbbbbb',
          'local-cccccccc',
        ],
      })
    );

    act(() => channels.connect());

    // C is neither current nor next, yet it arrives in the background so the
    // guest never has to pick the same file manually.
    await waitFor(
      () => {
        expect(received.has('local-aaaaaaaa')).toBe(true);
        expect(received.has('local-bbbbbbbb')).toBe(true);
        expect(received.has('local-cccccccc')).toBe(true);
      },
      { timeout: 15000 }
    );
    expect(received.get('local-cccccccc')?.size).toBe(c.file.size);

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 25000);
});
