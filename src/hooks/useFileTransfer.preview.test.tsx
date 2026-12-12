/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useFileTransfer, type CurrentLocalFile } from './useFileTransfer';
import { computeLocalMediaIntegrity } from '../localFile';
import { encodeChunkFrame } from '../transfer/fileTransfer';
import type { TransportFileChannel } from '../transport/types';
import type { LocalMediaMeta } from '../types';
import type {
  MediaStreamMediaSourceLike,
  MediaStreamSourceBufferLike,
} from '../transfer/mediaStream';
import type { PreviewRendition } from '../transfer/preview';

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

class FakeSourceBuffer implements MediaStreamSourceBufferLike {
  updating = false;
  appended: ArrayBuffer[] = [];
  aborted = false;
  private handlers = new Map<string, Set<() => void>>();

  appendBuffer(data: ArrayBuffer): void {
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
    // Emulate the browser firing sourceopen shortly after construction.
    setTimeout(() => this.open(), 0);
  }

  static isTypeSupported(mimeType: string): boolean {
    return mimeType.includes('mp4') || mimeType.includes('webm');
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

async function makeFile(
  name: string,
  size: number,
  mime = 'video/mp4'
): Promise<{ file: File; meta: LocalMediaMeta }> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 17 + 3) % 251;
  const file = new File([bytes], name, { type: mime });
  return {
    file,
    meta: {
      fileName: name,
      sizeBytes: file.size,
      durationSec: 90,
      mimeType: mime,
      integrity: await computeLocalMediaIntegrity(file),
    },
  };
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  FakeMediaSource.instances = [];
  vi.stubGlobal('MediaSource', FakeMediaSource);
  let nextUrl = 1;
  URL.createObjectURL = vi.fn(() => `blob:preview-${nextUrl++}`);
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

describe('useFileTransfer two-stage preview (#83)', () => {
  it('plays the 240p preview first, then swaps to the verified full file', async () => {
    const full = await makeFile('full.mp4', 400_000);
    const preview = await makeFile('full.240p.webm', 40_000, 'video/webm');
    const current: CurrentLocalFile = {
      videoId: 'local-aaaaaaaa',
      file: full.file,
      meta: full.meta,
    };
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const previewRendition: PreviewRendition = {
      file: preview.file,
      meta: preview.meta,
      width: 426,
      height: 240,
    };

    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal: current,
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        createPreview: async () => previewRendition,
        maxBytes: 8 * 1024 * 1024,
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
        activeVideoId: 'local-aaaaaaaa',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived,
        onStreamingReady,
        onStreamingEnded,
        maxBytes: 8 * 1024 * 1024,
      })
    );

    act(() => channels.connect());
    await waitFor(
      () => {
        expect(onStreamingReady).toHaveBeenCalledTimes(1);
      },
      { timeout: 10000 }
    );
    // The preview (not the full file) is the URL bound to the player first.
    expect(onStreamingReady.mock.calls[0][0]).toBe('local-aaaaaaaa');
    expect((onStreamingReady.mock.calls[0][2] as LocalMediaMeta).sizeBytes).toBe(
      preview.file.size
    );
    expect(FakeMediaSource.instances).toHaveLength(1);

    await waitFor(
      () => {
        expect(onFileReceived).toHaveBeenCalledTimes(1);
      },
      { timeout: 15000 }
    );
    const [videoId, receivedFile, receivedMeta] = onFileReceived.mock.calls[0];
    expect(videoId).toBe('local-aaaaaaaa');
    expect(receivedFile.size).toBe(full.file.size);
    expect((receivedMeta as LocalMediaMeta).sizeBytes).toBe(full.file.size);
    // The full stage did not open a second MSE stream or replace the preview
    // before the verified Blob was ready.
    expect(FakeMediaSource.instances).toHaveLength(1);
    expect(guest.result.current.status.phase).toBe('ready');
    await waitFor(() => {
      expect(onStreamingEnded).toHaveBeenCalledWith('local-aaaaaaaa');
    });

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 25000);

  it('releases the kept preview and notifies App once when retry is called', async () => {
    const full = await makeFile('full.mp4', 400_000);
    const preview = await makeFile('full.240p.webm', 40_000, 'video/webm');
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-aaaaaaaa',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived,
        onStreamingReady,
        onStreamingEnded,
        maxBytes: 8 * 1024 * 1024,
      })
    );

    act(() => channels.connect());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 21,
        videoId: 'local-aaaaaaaa',
        meta: preview.meta,
        totalBytes: preview.file.size,
        integrity: preview.meta.integrity,
        purpose: 'playback',
        rendition: 'preview',
      });
    });
    await waitFor(() => {
      expect(FakeMediaSource.instances).toHaveLength(1);
    });

    const previewBytes = await preview.file.arrayBuffer();
    act(() => {
      channels.host.send(
        'guest-1',
        encodeChunkFrame(21, 0, previewBytes)
      );
    });
    await waitFor(() => {
      expect(onStreamingReady).toHaveBeenCalledTimes(1);
    });
    const url = onStreamingReady.mock.calls[0][1];
    const mediaSource = FakeMediaSource.instances[0];
    act(() => mediaSource.open());
    await waitFor(() => {
      expect(guest.result.current.previewStatus.phase).toBe('streaming');
    });

    act(() => {
      channels.host.send('guest-1', { type: 'FILE_END', transferId: 21 });
    });
    await waitFor(
      () => {
        expect(guest.result.current.previewStatus.phase).toBe('ready');
      },
      { timeout: 10000 }
    );

    // A full-quality offer that is still in flight gives retry a non-idle
    // status; previewFirst keeps it from opening a second MediaSource.
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 22,
        videoId: 'local-aaaaaaaa',
        meta: full.meta,
        totalBytes: full.file.size,
        integrity: full.meta.integrity,
        purpose: 'playback',
        rendition: 'full',
        previewFirst: true,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });
    expect(onStreamingEnded).not.toHaveBeenCalled();

    act(() => guest.result.current.retry());

    expect(onStreamingEnded).toHaveBeenCalledTimes(1);
    expect(onStreamingEnded).toHaveBeenCalledWith('local-aaaaaaaa');
    expect(
      (URL.revokeObjectURL as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([revoked]) => revoked === url
      )
    ).toHaveLength(1);
    expect(mediaSource.sourceBuffer.aborted).toBe(true);
    expect(guest.result.current.status.phase).toBe('offering');
    expect(channels.host.delivered).toContainEqual({
      type: 'FILE_REQUEST',
      videoId: 'local-aaaaaaaa',
    });

    // The kept preview is gone, so another retry must not notify App again.
    act(() => guest.result.current.retry());
    expect(onStreamingEnded).toHaveBeenCalledTimes(1);
    expect(
      (URL.revokeObjectURL as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([revoked]) => revoked === url
      )
    ).toHaveLength(1);

    act(() => guest.unmount());
  }, 15000);

  it('does not open a second MediaSource for a full previewFirst offer while the preview is incoming', async () => {
    const full = await makeFile('full.mp4', 400_000);
    const preview = await makeFile('full.240p.webm', 40_000, 'video/webm');
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();
    const guest = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: false,
        myId: 'guest-1',
        hostPeerId: 'host-1',
        peers: [],
        currentLocal: null,
        activeVideoId: 'local-aaaaaaaa',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived,
        onStreamingReady,
        onStreamingEnded,
        maxBytes: 8 * 1024 * 1024,
      })
    );

    act(() => channels.connect());
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 31,
        videoId: 'local-aaaaaaaa',
        meta: preview.meta,
        totalBytes: preview.file.size,
        integrity: preview.meta.integrity,
        purpose: 'playback',
        rendition: 'preview',
      });
    });
    await waitFor(() => {
      expect(FakeMediaSource.instances).toHaveLength(1);
    });

    // The preview transfer is still receiving (no FILE_END yet), so the full
    // offer must not start a competing MSE stream.
    act(() => {
      channels.host.send('guest-1', {
        type: 'FILE_OFFER',
        transferId: 32,
        videoId: 'local-aaaaaaaa',
        meta: full.meta,
        totalBytes: full.file.size,
        integrity: full.meta.integrity,
        purpose: 'playback',
        rendition: 'full',
        previewFirst: true,
      });
    });
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('offering');
    });
    expect(FakeMediaSource.instances).toHaveLength(1);
    expect(onStreamingReady).not.toHaveBeenCalled();

    act(() => guest.unmount());
  }, 15000);

  it('falls back to the #81 full-file MSE path when WebCodecs is unavailable', async () => {
    const full = await makeFile('full.mp4', 80_000);
    const current: CurrentLocalFile = {
      videoId: 'local-cccccccc',
      file: full.file,
      meta: full.meta,
    };
    const channels = createChannelPair();
    const onFileReceived = vi.fn();
    const onStreamingReady = vi.fn();
    const onStreamingEnded = vi.fn();

    // No WebCodecs globals are installed (jsdom), so generatePreviewRendition
    // resolves to null and the host must not wait for a preview.
    const host = renderHook(() =>
      useFileTransfer({
        enabled: true,
        isHost: true,
        myId: 'host-1',
        hostPeerId: 'host-1',
        peers: ['guest-1'],
        currentLocal: current,
        activeVideoId: null,
        hasLocalFile: () => false,
        channel: channels.host,
        onFileReceived: vi.fn(),
        maxBytes: 8 * 1024 * 1024,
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
        activeVideoId: 'local-cccccccc',
        hasLocalFile: () => false,
        channel: channels.guest,
        onFileReceived,
        onStreamingReady,
        onStreamingEnded,
        maxBytes: 8 * 1024 * 1024,
      })
    );

    act(() => channels.connect());
    await waitFor(
      () => {
        expect(onStreamingReady).toHaveBeenCalledTimes(1);
      },
      { timeout: 10000 }
    );
    // Full-quality MSE progressive playback, exactly as #81.
    expect((onStreamingReady.mock.calls[0][2] as LocalMediaMeta).sizeBytes).toBe(
      full.file.size
    );
    await waitFor(() => {
      expect(guest.result.current.status.phase).toBe('streaming');
    });

    await waitFor(
      () => {
        expect(onFileReceived).toHaveBeenCalledTimes(1);
      },
      { timeout: 15000 }
    );
    expect(onFileReceived.mock.calls[0][1].size).toBe(full.file.size);

    act(() => {
      host.unmount();
      guest.unmount();
    });
  }, 25000);
});
