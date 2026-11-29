import { describe, expect, it, vi } from 'vitest';
import {
  createMediaStreamReceiver,
  isStreamingSupported,
  type MediaStreamMediaSourceLike,
  type MediaStreamSourceBufferLike,
} from './mediaStream';

type Handler = (event?: unknown) => void;

class FakeSourceBuffer implements MediaStreamSourceBufferLike {
  updating = false;
  appended: ArrayBuffer[] = [];
  aborted = false;
  failAppend = false;
  private handlers = new Map<string, Set<Handler>>();

  appendBuffer(data: ArrayBuffer): void {
    if (this.failAppend) {
      this.failAppend = false;
      throw new Error('append failed');
    }
    this.appended.push(data);
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.emit('updateend');
    });
  }

  abort(): void {
    this.aborted = true;
    this.updating = false;
  }

  addEventListener(type: string, listener: Handler): void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: Handler): void {
    this.handlers.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of [...(this.handlers.get(type) ?? [])]) listener();
  }
}

class FakeMediaSource implements MediaStreamMediaSourceLike {
  readyState = 'closed';
  sourceBuffer = new FakeSourceBuffer();
  ended = false;
  mimeType: string | null = null;
  private handlers = new Map<string, Set<Handler>>();

  addSourceBuffer(mimeType: string): MediaStreamSourceBufferLike {
    this.mimeType = mimeType;
    return this.sourceBuffer;
  }

  endOfStream(): void {
    this.ended = true;
    this.readyState = 'ended';
  }

  addEventListener(type: string, listener: Handler): void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: Handler): void {
    this.handlers.get(type)?.delete(listener);
  }

  open(): void {
    this.readyState = 'open';
    for (const listener of [...(this.handlers.get('sourceopen') ?? [])]) {
      listener();
    }
  }
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setup() {
  const mediaSource = new FakeMediaSource();
  const revoke = vi.fn();
  const onReady = vi.fn();
  const onError = vi.fn();
  const receiver = createMediaStreamReceiver({
    mimeType: 'video/webm; codecs="vp9"',
    onReady,
    onError,
    createMediaSource: () => mediaSource,
    createObjectURL: () => 'blob:fake-mse',
    revokeObjectURL: revoke,
  });
  if (!receiver) throw new Error('receiver was not created');
  return { mediaSource, revoke, onReady, onError, receiver };
}

describe('isStreamingSupported', () => {
  it('requires a non-empty mime type and isTypeSupported', () => {
    expect(
      isStreamingSupported('video/webm', {
        isTypeSupported: (mime) => mime === 'video/webm',
      })
    ).toBe(true);
    expect(
      isStreamingSupported('video/mp4', {
        isTypeSupported: () => false,
      })
    ).toBe(false);
    expect(
      isStreamingSupported('', { isTypeSupported: () => true })
    ).toBe(false);
    expect(isStreamingSupported('video/webm', null)).toBe(false);
  });
});

describe('createMediaStreamReceiver', () => {
  it('creates the SourceBuffer on sourceopen, appends in order and ends the stream', async () => {
    const { mediaSource, onReady, onError, receiver } = setup();
    expect(onReady).not.toHaveBeenCalled();

    mediaSource.open();
    expect(mediaSource.mimeType).toBe('video/webm; codecs="vp9"');
    expect(onReady).toHaveBeenCalledWith('blob:fake-mse', mediaSource);
    expect(receiver.ready).toBe(true);

    const one = new ArrayBuffer(4);
    const two = new ArrayBuffer(4);
    const three = new ArrayBuffer(4);
    receiver.append(one);
    receiver.append(two);
    receiver.append(three);

    // While the SourceBuffer is updating, only the first append is issued.
    expect(mediaSource.sourceBuffer.appended).toEqual([one]);
    await flushAsync();
    expect(mediaSource.sourceBuffer.appended).toEqual([one, two, three]);

    await receiver.finish();
    expect(mediaSource.ended).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('queues chunks that arrive before sourceopen', async () => {
    const { mediaSource, onReady, receiver } = setup();
    const one = new ArrayBuffer(2);
    const two = new ArrayBuffer(2);
    receiver.append(one);
    receiver.append(two);
    expect(mediaSource.sourceBuffer.appended).toEqual([]);

    mediaSource.open();
    expect(onReady).toHaveBeenCalledTimes(1);
    await flushAsync();
    expect(mediaSource.sourceBuffer.appended).toEqual([one, two]);
  });

  it('aborts the SourceBuffer and revokes the URL exactly once', () => {
    const { mediaSource, revoke, receiver } = setup();
    mediaSource.open();

    receiver.abort();
    receiver.abort();

    expect(mediaSource.sourceBuffer.aborted).toBe(true);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('blob:fake-mse');
    expect(receiver.aborted).toBe(true);
  });

  it('notifies an append failure only once and releases the URL', () => {
    const { mediaSource, revoke, onError, receiver } = setup();
    mediaSource.open();
    mediaSource.sourceBuffer.failAppend = true;

    receiver.append(new ArrayBuffer(2));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);

    // Further events after the failure must not notify again.
    mediaSource.sourceBuffer.emit('error');
    receiver.append(new ArrayBuffer(2));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(receiver.failed).toBe(true);
  });
});
