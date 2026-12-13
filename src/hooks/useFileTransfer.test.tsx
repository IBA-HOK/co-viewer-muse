/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useFileTransfer, type CurrentLocalFile } from './useFileTransfer';
import { computeLocalMediaIntegrity } from '../localFile';
import type { TransportFileChannel } from '../transport/types';
import type { LocalMediaMeta } from '../types';
import { encodeChunkFrame, FILE_CHANNEL_LABEL } from '../transfer/fileTransfer';

type Listener = (event: {
  kind: 'open' | 'close' | 'data';
  peerId: string;
  data?: unknown;
}) => void;

interface FakeChannel extends TransportFileChannel {
  connected: boolean;
  delivered: unknown[];
  sent: Array<{ peerId: string; data: unknown }>;
}

/**
 * In-memory pair of labelled file channels. Control frames from the host reach
 * the guest and vice versa; chunks are delivered asynchronously like PeerJS.
 */
function createChannelPair(): {
  host: FakeChannel;
  guest: FakeChannel;
  connect: () => void;
  emitData: (side: 'host' | 'guest', peerId: string, data: unknown) => void;
} {
  const listeners = { host: new Set<Listener>(), guest: new Set<Listener>() };
  const delivered: unknown[] = [];
  const sent: Array<{ peerId: string; data: unknown }> = [];
  const emit = (side: 'host' | 'guest', event: Parameters<Listener>[0]) => {
    for (const listener of [...listeners[side]]) listener(event);
  };
  let connected = false;
  const make = (side: 'host' | 'guest'): FakeChannel => {
    const other = side === 'host' ? 'guest' : 'host';
    const peerId = side === 'host' ? 'guest-1' : 'host-1';
    // The receiver sees the sender's peer id.
    const senderId = side === 'host' ? 'host-1' : 'guest-1';
    return {
      connected,
      delivered,
      sent,
      open() {
        if (connected) return;
        connected = true;
        queueMicrotask(() => {
          emit('host', { kind: 'open', peerId: 'guest-1' });
          emit('guest', { kind: 'open', peerId: 'host-1' });
        });
      },
      send(peerId: string, data: unknown) {
        if (!connected) return false;
        delivered.push(data);
        sent.push({ peerId, data });
        queueMicrotask(() => {
          emit(other, { kind: 'data', peerId: senderId, data });
        });
        return true;
      },
      close() {
        connected = false;
        emit(side, { kind: 'close', peerId });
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
    emitData: (side, peerId, data) => {
      emit(side, { kind: 'data', peerId, data });
    },
  };
}

/**
 * Like createChannelPair, but the hooks' `open()` calls never connect on their
 * own; a test explicitly emits open/close so a reconnect can be replayed.
 */
function createManualChannelPair(): {
  host: FakeChannel;
  guest: FakeChannel;
  connect: () => void;
  emitData: (side: 'host' | 'guest', peerId: string, data: unknown) => void;
} {
  const listeners = { host: new Set<Listener>(), guest: new Set<Listener>() };
  const delivered: unknown[] = [];
  const sent: Array<{ peerId: string; data: unknown }> = [];
  const emit = (side: 'host' | 'guest', event: Parameters<Listener>[0]) => {
    for (const listener of [...listeners[side]]) listener(event);
  };
  let connected = false;
  const make = (side: 'host' | 'guest'): FakeChannel => {
    const other = side === 'host' ? 'guest' : 'host';
    const peerId = side === 'host' ? 'guest-1' : 'host-1';
    const senderId = side === 'host' ? 'host-1' : 'guest-1';
    return {
      connected,
      delivered,
      sent,
      open() {
        // The test drives connect() explicitly.
      },
      send(peerId: string, data: unknown) {
        if (!connected) return false;
        delivered.push(data);
        sent.push({ peerId, data });
        for (const listener of [...listeners[other]]) {
          listener({ kind: 'data', peerId: senderId, data });
        }
        return true;
      },
      close() {
        connected = false;
        emit(side, { kind: 'close', peerId });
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
      connected = true;
      emit('host', { kind: 'open', peerId: 'guest-1' });
      emit('guest', { kind: 'open', peerId: 'host-1' });
    },
    emitData: (side, peerId, data) => {
      emit(side, { kind: 'data', peerId, data });
    },
  };
}

async function makeLocalFile(size = 40000): Promise<{
  file: File;
  meta: LocalMediaMeta;
}> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
  const file = new File([bytes], 'holiday.mp4', { type: 'video/mp4' });
  const integrity = await computeLocalMediaIntegrity(file);
  return {
    file,
    meta: {
      fileName: 'holiday.mp4',
      sizeBytes: file.size,
      durationSec: 42,
      mimeType: 'video/mp4',
      integrity,
    },
  };
}

describe('useFileTransfer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('transfers a file over the dedicated channel and verifies it', async () => {
    const { file, meta } = await makeLocalFile();
    const currentLocal: CurrentLocalFile = {
      videoId: 'local-abcdefgh',
      file,
      meta,
    };
    const channels = createChannelPair();
    const onFileReceived = vi.fn();

    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal,
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        maxBytes: 1024 * 1024,
      })
    );

    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived,
        maxBytes: 1024 * 1024,
      })
    );

    // Host opens the dedicated channel; the offer follows on open.
    act(() => channels.host.open());

    await waitFor(
      () => {
        expect(onFileReceived).toHaveBeenCalledTimes(1);
      },
      { timeout: 10000 }
    );

    const [videoId, receivedFile, receivedMeta] =
      onFileReceived.mock.calls[0];
    expect(videoId).toBe('local-abcdefgh');
    expect(receivedFile.size).toBe(file.size);
    expect(receivedMeta.integrity?.hashes).toEqual(meta.integrity?.hashes);
    expect(guest.result.current.status.phase).toBe('ready');
    // The sync channel never sees any of this; it all went over the file channel.
    expect(channels.host.delivered.length).toBeGreaterThan(0);

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 15000);

  it('rejects an oversized offer with a distribution error', async () => {
    const { file, meta } = await makeLocalFile();
    const channels = createChannelPair();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 10,
      })
    );

    act(() => {
      channels.guest.isOpen();
      // Simulate the host's channel opening and offering the file.
      channels.host.open();
    });
    // The host side of the fake pair must send an actual offer.
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 1,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });

    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('error');
    });
    const status = guest.result.current.status;
    expect(status.phase).toBe('error');
    if (status.phase === 'error') {
      expect(status.message).toContain('配布できません');
      expect(status.retryable).toBe(false);
    }

    act(() => guest.unmount());
  });

  it('cancels an in-flight receive when the queue moves to another item', async () => {
    const { file, meta } = await makeLocalFile();
    const channels = createChannelPair();
    const guest = renderHook(
      (props: { activeVideoId: string }) =>
        useFileTransfer({
          enabled: true,
          isHost: false,
          myId: 'guest-1',
          hostPeerId: 'host-1',
          peers: [],
          currentLocal: null,
          activeVideoId: props.activeVideoId,
          hasLocalFile: () => false,
          channel: channels.guest,
          onFileReceived: vi.fn(),
          maxBytes: 1024 * 1024,
        }),
      { initialProps: { activeVideoId: 'local-abcdefgh' } }
    );

    act(() => channels.host.open());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 9,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });

    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    act(() => guest.rerender({ activeVideoId: 'local-zzzzzzzz' }));

    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('cancelled');
    });

    act(() => guest.unmount());
  });

  it('ignores file control and chunk traffic from non-host peers', async () => {
    const { file, meta } = await makeLocalFile();
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived,
        onStreamingReady,
        maxBytes: 1024 * 1024,
      })
    );

    act(() => channels.guest.open());

    const attackerOffer = {
      type: 'FILE_OFFER',
      transferId: 1,
      videoId: 'local-abcdefgh',
      meta,
      totalBytes: file.size,
      integrity: meta.integrity,
    };
    act(() => channels.emitData('guest', 'attacker-1', attackerOffer));

    await act(async () => {
      await Promise.resolve();
    });

    // No accept (or cancel) was ever sent back to the attacker.
    expect(channels.guest.sent).toHaveLength(0);
    expect(onFileReceived).not.toHaveBeenCalled();
    expect(onStreamingReady).not.toHaveBeenCalled();

    // The host is still served normally: offer, chunks and FILE_END verify.
    act(() => {
      channels.host.send('guest-1', { ...attackerOffer, transferId: 2 });
    });
    await waitFor(() => {
      expect(
        channels.guest.sent.some(
          (message) =>
            message.peerId === 'host-1' &&
            (message.data as { type?: string }).type === 'FILE_ACCEPT'
        )
      ).toBe(true);
    });
    const bytes = await file.arrayBuffer();
    act(() => {
      channels.host.send('guest-1', encodeChunkFrame(2, 0, bytes));
      channels.host.send('guest-1', { type: 'FILE_END', transferId: 2 });
    });
    await waitFor(
      () => {
        expect(onFileReceived).toHaveBeenCalledTimes(1);
      },
      { timeout: 10000 }
    );
    expect(onStreamingReady).not.toHaveBeenCalled();

    act(() => guest.unmount());
  }, 15000);

  it('serves FILE_REQUEST only to peers in the room', async () => {
    const { file, meta } = await makeLocalFile();
    const currentLocal: CurrentLocalFile = {
      videoId: 'local-abcdefgh',
      file,
      meta,
    };
    const channels = createChannelPair();
    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal,
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        createPreview: async () => null,
        maxBytes: 1024 * 1024,
      })
    );
    const isOfferTo = (peerId: string): boolean =>
      channels.host.sent.some(
        (message) =>
          message.peerId === peerId &&
          (message.data as { type?: string }).type === 'FILE_OFFER'
      );

    act(() => channels.host.open());
    await waitFor(() => expect(isOfferTo('guest-1')).toBe(true));
    channels.host.sent.length = 0;

    act(() => {
      channels.emitData('host', 'guest-1', {
        type: 'FILE_REQUEST',
        videoId: 'local-abcdefgh',
      });
    });
    await waitFor(() => expect(isOfferTo('guest-1')).toBe(true));

    channels.host.sent.length = 0;
    act(() => {
      channels.emitData('host', 'stranger-1', {
        type: 'FILE_REQUEST',
        videoId: 'local-abcdefgh',
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Neither an offer nor a chunk was addressed to the stranger.
    expect(
      channels.host.sent.filter((message) => message.peerId === 'stranger-1')
    ).toHaveLength(0);

    act(() => host.unmount());
  }, 15000);

  it('re-offers the current local file once the file channel reconnects', async () => {
    const { file, meta } = await makeLocalFile();
    const currentLocal: CurrentLocalFile = {
      videoId: 'local-abcdefgh',
      file,
      meta,
    };
    const channels = createManualChannelPair();
    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal,
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        createPreview: async () => null,
        maxBytes: 1024 * 1024,
      })
    );
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 1024 * 1024,
      })
    );
    const offers = () =>
      channels.host.sent.filter(
        (message) =>
          message.peerId === 'guest-1' &&
          (message.data as { type?: string }).type === 'FILE_OFFER'
      );

    act(() => channels.connect());
    await waitFor(() => expect(offers()).toHaveLength(1));
    const firstTransferId = (offers()[0].data as { transferId: number })
      .transferId;

    // Both ends observe the close: the host drops its entry and the guest
    // keeps whatever it already received.
    act(() => {
      channels.host.close();
      channels.guest.close();
    });
    channels.host.sent.length = 0;

    act(() => channels.connect());
    await waitFor(() => expect(offers()).toHaveLength(1));
    expect((offers()[0].data as { transferId: number }).transferId).not.toBe(
      firstTransferId
    );

    // A duplicate open must not resend the same offer.
    act(() => channels.connect());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(offers()).toHaveLength(1);

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 15000);

  it('resumes a re-offer from the bytes the guest kept across close', async () => {
    const { file, meta } = await makeLocalFile();
    const currentLocal: CurrentLocalFile = {
      videoId: 'local-abcdefgh',
      file,
      meta,
    };
    const channels = createManualChannelPair();
    const host = renderHook(
      (props: { currentLocal: CurrentLocalFile | null }) =>
        useFileTransfer({
          enabled: true,
          isHost: true,
          myId: 'host-1',
          hostPeerId: 'host-1',
          peers: ['guest-1'],
          currentLocal: props.currentLocal,
          activeVideoId: null,
          hasLocalFile: () => false,
          channel: channels.host,
          onFileReceived: vi.fn(),
          createPreview: async () => null,
          maxBytes: 1024 * 1024,
        }),
      { initialProps: { currentLocal: null } }
    );
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 1024 * 1024,
      })
    );

    act(() => channels.connect());
    const bytes = new Uint8Array(await file.arrayBuffer());
    const firstChunk = bytes.buffer.slice(0, 16384);
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 77,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });
    act(() => {
      channels.host.send('guest-1', encodeChunkFrame(77, 0, firstChunk));
    });
    await waitFor(() => {
      const status = guest.result.current.status;
      expect(status.phase).toBe('transferring');
      if (status.phase === 'transferring') {
        expect(status.receivedBytes).toBe(firstChunk.byteLength);
      }
    });

    act(() => {
      channels.host.close();
      channels.guest.close();
    });
    act(() => host.rerender({ currentLocal }));
    channels.guest.sent.length = 0;

    act(() => channels.connect());
    await waitFor(() => {
      expect(
        channels.guest.sent.some(
          (message) =>
            message.peerId === 'host-1' &&
            (message.data as { type?: string }).type === 'FILE_ACCEPT' &&
            (message.data as { offset?: number }).offset ===
              firstChunk.byteLength
        )
      ).toBe(true);
    });

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 15000);

  it('does not auto-offer a user-cancelled item until the guest retries', async () => {
    const { file, meta } = await makeLocalFile();
    const currentLocal: CurrentLocalFile = {
      videoId: 'local-abcdefgh',
      file,
      meta,
    };
    const channels = createManualChannelPair();
    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal,
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        createPreview: async () => null,
        maxBytes: 1024 * 1024,
      })
    );
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 1024 * 1024,
      })
    );
    const offers = () =>
      channels.host.sent.filter(
        (message) =>
          message.peerId === 'guest-1' &&
          (message.data as { type?: string }).type === 'FILE_OFFER'
      );

    act(() => channels.connect());
    await waitFor(() => expect(offers()).toHaveLength(1));
    const transferId = (offers()[0].data as { transferId: number })
      .transferId;

    act(() => {
      channels.emitData('host', 'guest-1', {
        type: 'FILE_CANCEL',
        transferId,
        reason: 'user',
      });
    });
    act(() => {
      channels.host.close();
      channels.guest.close();
    });
    channels.host.sent.length = 0;

    act(() => channels.connect());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(offers()).toHaveLength(0);

    act(() => {
      channels.emitData('host', 'guest-1', {
        type: 'FILE_REQUEST',
        videoId: 'local-abcdefgh',
      });
    });
    await waitFor(() => expect(offers()).toHaveLength(1));

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 15000);

  it('dismisses a terminal error back to idle without sending FILE_CANCEL', async () => {
    const { file, meta } = await makeLocalFile();
    const channels = createChannelPair();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 10,
      })
    );

    act(() => channels.connect());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 31,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('error');
    });

    channels.guest.sent.length = 0;
    act(() => guest.result.current.dismiss());

    expect(guest.result.current.status.phase).toBe('idle');
    expect(
      channels.guest.sent.filter(
        (message) =>
          (message.data as { type?: string }).type === 'FILE_CANCEL'
      )
    ).toHaveLength(0);

    act(() => guest.unmount());
  });

  it('dismisses an in-flight receive as a user cancellation', async () => {
    const { file, meta } = await makeLocalFile();
    const channels = createChannelPair();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 1024 * 1024,
      })
    );

    act(() => channels.connect());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 32,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    channels.guest.sent.length = 0;
    act(() => guest.result.current.dismiss());

    expect(guest.result.current.status.phase).toBe('cancelled');
    expect(
      channels.guest.sent.some(
        (message) =>
          (message.data as { type?: string; reason?: string }).type ===
            'FILE_CANCEL' &&
          (message.data as { reason?: string }).reason === 'user'
      )
    ).toBe(true);

    act(() => guest.unmount());
  });

  it('cancels a retry waiting for FILE_OFFER and rejects the late offer', async () => {
    const { file, meta } = await makeLocalFile();
    const channels = createChannelPair();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 1024 * 1024,
      })
    );
    const offer = (transferId: number) => ({
      type: 'FILE_OFFER',
      transferId,
      videoId: 'local-abcdefgh',
      meta,
      totalBytes: file.size,
      integrity: meta.integrity,
    });
    const sentOfType = (type: string) =>
      channels.guest.sent.filter(
        (message) => (message.data as { type?: string }).type === type
      );

    act(() => channels.connect());
    // Fail an offer so retry() starts from a terminal error.
    act(() => {
      channels.host.send('guest-1', offer(41));
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });
    act(() => {
      channels.host.send('guest-1', { type: 'FILE_END', transferId: 41 });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('error');
    });

    channels.guest.sent.length = 0;
    act(() => guest.result.current.retry());
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });
    expect(sentOfType('FILE_REQUEST')).toHaveLength(1);

    // Cancel while the retried offer is still in flight.
    act(() => guest.result.current.cancel());
    expect(guest.result.current.status.phase).toBe('cancelled');

    channels.guest.sent.length = 0;
    act(() => {
      channels.host.send('guest-1', offer(42));
    });
    await waitFor(() => {
      expect(
        sentOfType('FILE_CANCEL').some(
          (message) =>
            (message.data as { reason?: string }).reason === 'user'
        )
      ).toBe(true);
    });
    expect(sentOfType('FILE_ACCEPT')).toHaveLength(0);
    expect(guest.result.current.status.phase).toBe('cancelled');

    // A fresh retry forgets the cancellation and accepts the next offer.
    act(() => guest.result.current.retry());
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });
    channels.guest.sent.length = 0;
    act(() => {
      channels.host.send('guest-1', offer(43));
    });
    await waitFor(() => {
      expect(sentOfType('FILE_ACCEPT')).toHaveLength(1);
    });
    expect(guest.result.current.status.phase).toBe('offering');

    act(() => guest.unmount());
  }, 15000);

  it('dismiss clears a cancelled retry so a later offer is accepted', async () => {
    const { file, meta } = await makeLocalFile();
    const channels = createChannelPair();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-abcdefgh',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived: vi.fn(),
        maxBytes: 1024 * 1024,
      })
    );
    const offer = (transferId: number) => ({
      type: 'FILE_OFFER',
      transferId,
      videoId: 'local-abcdefgh',
      meta,
      totalBytes: file.size,
      integrity: meta.integrity,
    });
    const sentOfType = (type: string) =>
      channels.guest.sent.filter(
        (message) => (message.data as { type?: string }).type === type
      );

    act(() => channels.connect());
    act(() => {
      channels.host.send('guest-1', offer(51));
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });
    act(() => {
      channels.host.send('guest-1', { type: 'FILE_END', transferId: 51 });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('error');
    });

    act(() => guest.result.current.retry());
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });
    act(() => guest.result.current.cancel());
    expect(guest.result.current.status.phase).toBe('cancelled');

    act(() => guest.result.current.dismiss());
    expect(guest.result.current.status.phase).toBe('idle');

    channels.guest.sent.length = 0;
    act(() => {
      channels.host.send('guest-1', offer(52));
    });
    await waitFor(() => {
      expect(sentOfType('FILE_ACCEPT')).toHaveLength(1);
    });
    expect(guest.result.current.status.phase).toBe('offering');

    act(() => guest.unmount());
  }, 15000);

  it('does not preview or offer a current file over maxBytes', async () => {
    const maxBytes = 1024 * 1024;
    const { file, meta } = await makeLocalFile(maxBytes + 1);
    const videoId = 'local-too-large';
    const channels = createManualChannelPair();
    const createPreview = vi.fn(async () => ({
      file: new File([new Uint8Array(100)], 'preview.webm', {
        type: 'video/webm',
      }),
      meta: {
        ...meta,
        fileName: 'preview.webm',
        sizeBytes: 100,
        mimeType: 'video/webm',
      },
      width: 426,
      height: 240,
    }));
    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal: { videoId, file, meta },
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        createPreview,
        maxBytes,
      })
    );

    act(() => channels.connect());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(createPreview).not.toHaveBeenCalled();
    expect(
      channels.host.sent.filter(
        (message) =>
          message.peerId === 'guest-1' &&
          (message.data as { type?: string; videoId?: string }).type ===
            'FILE_OFFER' &&
          (message.data as { videoId?: string }).videoId === videoId
      )
    ).toHaveLength(0);

    act(() => host.unmount());
  });

  it('does not preview or offer a prefetch file over maxBytes', async () => {
    const maxBytes = 1024 * 1024;
    const { file, meta } = await makeLocalFile(maxBytes + 1);
    const videoId = 'local-prefetch-too-large';
    const channels = createManualChannelPair();
    const createPreview = vi.fn(async () => null);
    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal: null,
        prefetchLocal: { videoId, file, meta },
        prefetchVideoId: videoId,
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        createPreview,
        maxBytes,
      })
    );

    act(() => channels.connect());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(createPreview).not.toHaveBeenCalled();
    expect(
      channels.host.sent.filter(
        (message) =>
          message.peerId === 'guest-1' &&
          (message.data as { type?: string; videoId?: string }).type ===
            'FILE_OFFER' &&
          (message.data as { videoId?: string }).videoId === videoId
      )
    ).toHaveLength(0);

    act(() => host.unmount());
  });

  it('still previews and offers files at or below maxBytes', async () => {
    const maxBytes = 40000;
    const run = async (size: number, videoId: string) => {
      const { file, meta } = await makeLocalFile(size);
      const channels = createManualChannelPair();
      const previewFile = new File(
        [new Uint8Array(1000)],
        'preview.webm',
        { type: 'video/webm' }
      );
      const createPreview = vi.fn(async () => ({
        file: previewFile,
        meta: {
          ...meta,
          fileName: 'preview.webm',
          sizeBytes: previewFile.size,
          mimeType: 'video/webm',
        },
        width: 426,
        height: 240,
      }));
      const host = renderHook(() =>
        useFileTransfer({
          enabled: true,
          isHost: true,
          myId: 'host-1',
          hostPeerId: 'host-1',
          peers: ['guest-1'],
          currentLocal: { videoId, file, meta },
          activeVideoId: null,
          hasLocalFile: () => false,
          channel: channels.host,
          onFileReceived: vi.fn(),
          createPreview,
          maxBytes,
        })
      );

      act(() => channels.connect());
      await waitFor(() => {
        const offers = channels.host.sent.filter(
          (message) =>
            message.peerId === 'guest-1' &&
            (message.data as { type?: string; videoId?: string }).type ===
              'FILE_OFFER' &&
            (message.data as { videoId?: string }).videoId === videoId
        );
        expect(offers).toHaveLength(2);
        expect(
          offers.map(
            (message) => (message.data as { rendition?: string }).rendition
          )
        ).toEqual(['preview', 'full']);
      });
      expect(createPreview).toHaveBeenCalledTimes(1);

      act(() => host.unmount());
    };

    await run(maxBytes, 'local-exact-limit');
    await run(maxBytes - 1, 'local-under-limit');
  });

  it('exposes the dedicated label for the PeerJS channel', () => {
    expect(FILE_CHANNEL_LABEL).toBe('co-viewer-file-v1');
  });
});
