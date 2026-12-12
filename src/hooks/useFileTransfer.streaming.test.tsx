/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useFileTransfer } from './useFileTransfer';
import { computeLocalMediaIntegrity } from '../localFile';
import type { TransportFileChannel } from '../transport/types';
import type { LocalMediaMeta } from '../types';
import { encodeChunkFrame } from '../transfer/fileTransfer';
import type {
  MediaStreamMediaSourceLike,
  MediaStreamSourceBufferLike,
} from '../transfer/mediaStream';

type Listener = (event: {
  kind: 'open' | 'close' | 'data';
  peerId: string;
  data?: unknown;
}) => void;

interface FakeChannel extends TransportFileChannel {
  delivered: unknown[];
}

function createChannelPair(): {
  host: FakeChannel;
  guest: FakeChannel;
} {
  const listeners = { host: new Set<Listener>(), guest: new Set<Listener>() };
  const delivered: unknown[] = [];
  const emit = (side: 'host' | 'guest', event: Parameters<Listener>[0]) => {
    for (const listener of [...listeners[side]]) listener(event);
  };
  let connected = false;
  const make = (side: 'host' | 'guest'): FakeChannel => {
    const other = side === 'host' ? 'guest' : 'host';
    const peerId = side === 'host' ? 'guest-1' : 'host-1';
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
  return { host: make('host'), guest: make('guest') };
}

class FakeSourceBuffer implements MediaStreamSourceBufferLike {
  updating = false;
  appended: ArrayBuffer[] = [];
  aborted = false;
  failAppend = false;
  private handlers = new Map<string, Set<() => void>>();

  appendBuffer(data: ArrayBuffer): void {
    if (this.failAppend) {
      this.failAppend = false;
      throw new Error('append failed');
    }
    this.appended.push(data);
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      for (const listener of [...(this.handlers.get('updateend') ?? [])]) {
        listener();
      }
    });
  }

  abort(): void {
    this.aborted = true;
  }

  addEventListener(type: string, listener: () => void): void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.handlers.get(type)?.delete(listener);
  }
}

class FakeMediaSource implements MediaStreamMediaSourceLike {
  static instances: FakeMediaSource[] = [];
  readyState = 'closed';
  sourceBuffer = new FakeSourceBuffer();
  ended = false;
  private handlers = new Map<string, Set<() => void>>();

  constructor() {
    FakeMediaSource.instances.push(this);
  }

  static isTypeSupported(mimeType: string): boolean {
    return mimeType.includes('mp4');
  }

  addSourceBuffer(): MediaStreamSourceBufferLike {
    return this.sourceBuffer;
  }

  endOfStream(): void {
    this.ended = true;
    this.readyState = 'ended';
  }

  addEventListener(type: string, listener: () => void): void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.handlers.get(type)?.delete(listener);
  }

  open(): void {
    this.readyState = 'open';
    for (const listener of [...(this.handlers.get('sourceopen') ?? [])]) {
      listener();
    }
  }
}

async function makeLocalFile(): Promise<{
  file: File;
  meta: LocalMediaMeta;
  chunks: ArrayBuffer[];
}> {
  const bytes = new Uint8Array(40000);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) % 251;
  const file = new File([bytes], 'stream.mp4', { type: 'video/mp4' });
  const integrity = await computeLocalMediaIntegrity(file);
  const chunks: ArrayBuffer[] = [];
  const chunkSize = 20000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.slice(offset, offset + chunkSize).buffer as ArrayBuffer);
  }
  return {
    file,
    meta: {
      fileName: 'stream.mp4',
      sizeBytes: file.size,
      durationSec: 42,
      mimeType: 'video/mp4',
      integrity,
    },
    chunks,
  };
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  FakeMediaSource.instances = [];
  vi.stubGlobal('MediaSource', FakeMediaSource);
  let nextUrl = 1;
  URL.createObjectURL = vi.fn(() => `blob:test-${nextUrl++}`);
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

function renderGuest(
  channel: TransportFileChannel,
  activeVideoId: string | (() => string),
  onFileReceived: ReturnType<typeof vi.fn>,
  onStreamingReady: ReturnType<typeof vi.fn>,
  onStreamingEnded: ReturnType<typeof vi.fn>
) {
  return renderHook(() =>
    useFileTransfer({
      enabled: true,
      isHost: false,
      myId: 'guest-1',
      hostPeerId: 'host-1',
      peers: [],
      currentLocal: null,
      activeVideoId:
        typeof activeVideoId === 'function'
          ? activeVideoId()
          : activeVideoId,
      hasLocalFile: () => false,
      channel,
      onFileReceived,
      onStreamingReady,
      onStreamingEnded,
      maxBytes: 1024 * 1024,
    })
  );
}

describe('useFileTransfer MSE streaming', () => {
  it('exposes the MediaSource URL while chunks arrive and ends the stream on FILE_END', async () => {
    const { file, meta, chunks } = await makeLocalFile();
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const guest = renderGuest(
      channels.guest,
      'local-abcdefgh',
      onFileReceived,
      onStreamingReady,
      onStreamingEnded
    );

    act(() => channels.host.open());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 11,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });

    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    // The first chunk travels before sourceopen; it must be queued, not lost.
    act(() => {
      channels.host.send(
        'guest-1',
        encodeChunkFrame(11, 0, chunks[0])
      );
    });
    await waitFor(() => {
      const status = guest.result.current.status;
      expect(
        status.phase === 'transferring' ? status.receivedBytes : -1
      ).toBe(chunks[0].byteLength);
    });
    // The URL must reach the player before sourceopen: a real MediaSource only
    // opens once the URL has been attached to a media element.
    expect(onStreamingReady).toHaveBeenCalledTimes(1);
    expect(onStreamingReady.mock.calls[0][1]).toMatch(/^blob:test-/);

    const mediaSource = FakeMediaSource.instances[0];
    expect(mediaSource).toBeTruthy();
    act(() => mediaSource.open());

    await waitFor(() => {
      expect(onStreamingReady).toHaveBeenCalledTimes(1);
      expect(guest.result.current.status.phase).toBe('streaming');
    });
    expect(onStreamingReady.mock.calls[0][0]).toBe('local-abcdefgh');
    expect(onStreamingReady.mock.calls[0][1]).toMatch(/^blob:test-/);
    expect(mediaSource.sourceBuffer.appended).toHaveLength(1);

    act(() => {
      channels.host.send(
        'guest-1',
        encodeChunkFrame(11, chunks[0].byteLength, chunks[1])
      );
    });
    await waitFor(() => {
      const status = guest.result.current.status;
      expect(
        status.phase === 'streaming' ? status.receivedBytes : -1
      ).toBe(file.size);
    });

    act(() => {
      channels.host.send('guest-1', { type: 'FILE_END', transferId: 11 });
    });

    await waitFor(
      () => {
        expect(onFileReceived).toHaveBeenCalledTimes(1);
      },
      { timeout: 10000 }
    );
    await waitFor(() => {
      expect(mediaSource.ended).toBe(true);
    });
    expect(guest.result.current.status.phase).toBe('ready');
    // The finished stream is replaced by the verified Blob URL.
    expect(onStreamingEnded).toHaveBeenCalledWith('local-abcdefgh');
    await waitFor(() => {
      expect(mediaSource.sourceBuffer.aborted).toBe(true);
    });

    // The full Blob has already replaced the MSE entry, so a retry has no
    // kept preview to end and must not notify App a second time.
    act(() => guest.result.current.retry());
    expect(onStreamingEnded).toHaveBeenCalledTimes(1);

    act(() => guest.unmount());
  }, 15000);

  it('streams a previewFirst full offer when no preview was received', async () => {
    const { file, meta, chunks } = await makeLocalFile();
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const guest = renderGuest(
      channels.guest,
      'local-abcdefgh',
      onFileReceived,
      onStreamingReady,
      onStreamingEnded
    );

    act(() => channels.host.open());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 15,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
        purpose: 'playback',
        rendition: 'full',
        previewFirst: true,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    act(() => {
      channels.host.send('guest-1', encodeChunkFrame(15, 0, chunks[0]));
    });
    await waitFor(() => {
      expect(onStreamingReady).toHaveBeenCalledTimes(1);
    });
    expect(FakeMediaSource.instances).toHaveLength(1);
    expect(onStreamingReady.mock.calls[0][0]).toBe('local-abcdefgh');
    expect(
      (onStreamingReady.mock.calls[0][2] as LocalMediaMeta).sizeBytes
    ).toBe(file.size);

    act(() => guest.unmount());
  }, 15000);

  it('streams a previewFirst full offer after an unsupported preview was skipped', async () => {
    const { file, meta, chunks } = await makeLocalFile();
    const previewFile = new File([new Uint8Array(2000)], 'stream.preview.avi', {
      type: 'video/x-msvideo',
    });
    const previewMeta: LocalMediaMeta = {
      fileName: previewFile.name,
      sizeBytes: previewFile.size,
      durationSec: 42,
      mimeType: previewFile.type,
      integrity: await computeLocalMediaIntegrity(previewFile),
    };
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const guest = renderGuest(
      channels.guest,
      'local-abcdefgh',
      onFileReceived,
      onStreamingReady,
      onStreamingEnded
    );

    act(() => channels.host.open());
    // The preview MIME type cannot be streamed with MSE, so this offer stays
    // registered without a MediaSource while its bytes arrive.
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 15,
        videoId: 'local-abcdefgh',
        meta: previewMeta,
        totalBytes: previewFile.size,
        integrity: previewMeta.integrity,
        purpose: 'playback',
        rendition: 'preview',
      });
    });
    expect(FakeMediaSource.instances).toHaveLength(0);

    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 16,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
        purpose: 'playback',
        rendition: 'full',
        previewFirst: true,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    act(() => {
      channels.host.send('guest-1', encodeChunkFrame(16, 0, chunks[0]));
    });
    await waitFor(() => {
      expect(onStreamingReady).toHaveBeenCalledTimes(1);
    });
    expect(FakeMediaSource.instances).toHaveLength(1);
    expect(onStreamingReady.mock.calls[0][0]).toBe('local-abcdefgh');

    act(() => guest.unmount());
  }, 15000);

  it('continues the transfer when an append fails and falls back to the Blob path', async () => {
    const { file, meta, chunks } = await makeLocalFile();
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const guest = renderGuest(
      channels.guest,
      'local-abcdefgh',
      onFileReceived,
      onStreamingReady,
      onStreamingEnded
    );

    act(() => channels.host.open());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 12,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    const mediaSource = FakeMediaSource.instances[0];
    act(() => mediaSource.open());
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('streaming');
    });

    mediaSource.sourceBuffer.failAppend = true;
    act(() => {
      channels.host.send('guest-1', encodeChunkFrame(12, 0, chunks[0]));
    });

    await waitFor(() => {
      expect(onStreamingEnded).toHaveBeenCalledWith('local-abcdefgh');
      expect(guest.result.current.status.phase).toBe('transferring');
    });
    expect(mediaSource.sourceBuffer.aborted).toBe(true);

    act(() => {
      channels.host.send(
        'guest-1',
        encodeChunkFrame(12, chunks[0].byteLength, chunks[1])
      );
      channels.host.send('guest-1', { type: 'FILE_END', transferId: 12 });
    });

    await waitFor(
      () => {
        expect(onFileReceived).toHaveBeenCalledTimes(1);
      },
      { timeout: 10000 }
    );
    expect(guest.result.current.status.phase).toBe('ready');
    const [videoId, receivedFile] = onFileReceived.mock.calls[0];
    expect(videoId).toBe('local-abcdefgh');
    expect(receivedFile.size).toBe(file.size);

    act(() => guest.unmount());
  }, 15000);

  it('aborts the MediaSource and releases its URL when cancelled', async () => {
    const { file, meta, chunks } = await makeLocalFile();
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const guest = renderGuest(
      channels.guest,
      'local-abcdefgh',
      onFileReceived,
      onStreamingReady,
      onStreamingEnded
    );

    act(() => channels.host.open());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 13,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    act(() => {
      channels.host.send('guest-1', encodeChunkFrame(13, 0, chunks[0]));
    });
    await waitFor(() => {
      expect(onStreamingReady).toHaveBeenCalledTimes(1);
    });

    const mediaSource = FakeMediaSource.instances[0];
    act(() => mediaSource.open());
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('streaming');
    });
    const url = onStreamingReady.mock.calls[0][1];

    act(() => guest.result.current.cancel());

    await waitFor(() => {
      expect(mediaSource.sourceBuffer.aborted).toBe(true);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
      expect(onStreamingEnded).toHaveBeenCalledWith('local-abcdefgh');
    });
    expect(guest.result.current.status.phase).toBe('cancelled');

    act(() => guest.unmount());
  }, 15000);

  it('aborts the MediaSource and releases its URL on a queue change', async () => {
    const { file, meta, chunks } = await makeLocalFile();
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    let activeVideoId = 'local-abcdefgh';
    const guest = renderGuest(
      channels.guest,
      () => activeVideoId,
      onFileReceived,
      onStreamingReady,
      onStreamingEnded
    );

    act(() => channels.host.open());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 14,
        videoId: 'local-abcdefgh',
        meta,
        totalBytes: file.size,
        integrity: meta.integrity,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });

    act(() => {
      channels.host.send('guest-1', encodeChunkFrame(14, 0, chunks[0]));
    });
    await waitFor(() => {
      expect(onStreamingReady).toHaveBeenCalledTimes(1);
    });
    const url = onStreamingReady.mock.calls[0][1];
    const mediaSource = FakeMediaSource.instances[0];
    act(() => mediaSource.open());
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('streaming');
    });

    activeVideoId = 'local-zzzzzzzz';
    act(() => guest.rerender());

    await waitFor(() => {
      expect(mediaSource.sourceBuffer.aborted).toBe(true);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
      expect(onStreamingEnded).toHaveBeenCalledWith('local-abcdefgh');
    });
    expect(guest.result.current.status.phase).toBe('cancelled');
    if (guest.result.current.status.phase === 'cancelled') {
      expect(guest.result.current.status.reason).toBe('queue-changed');
    }

    act(() => guest.unmount());
  }, 15000);
});
