import { describe, expect, it } from 'vitest';
import {
  PARTIAL_TRANSFER_MAX_BYTES,
  PARTIAL_TRANSFER_MAX_ENTRIES,
  storePartialTransfer,
  type PartialTransfer,
} from './useFileTransfer';

function partial(videoId: string, receivedBytes: number): PartialTransfer {
  return {
    videoId,
    totalBytes: receivedBytes * 2,
    chunks: [],
    receivedBytes,
  };
}

function totalReceived(partials: Map<string, PartialTransfer>): number {
  let total = 0;
  for (const entry of partials.values()) total += entry.receivedBytes;
  return total;
}

describe('storePartialTransfer', () => {
  it('evicts the oldest partial once the byte cap is exceeded', () => {
    const partials = new Map<string, PartialTransfer>();
    const size = Math.floor(PARTIAL_TRANSFER_MAX_BYTES / 2);

    storePartialTransfer(partials, 'first', partial('video-1', size));
    storePartialTransfer(partials, 'second', partial('video-2', size));
    expect(partials.size).toBe(2);

    storePartialTransfer(partials, 'third', partial('video-3', size));

    expect([...partials.keys()]).toEqual(['second', 'third']);
    expect(totalReceived(partials)).toBeLessThanOrEqual(
      PARTIAL_TRANSFER_MAX_BYTES
    );
  });

  it('keeps the active and prefetch videos in preference to older partials', () => {
    const partials = new Map<string, PartialTransfer>();
    const size = 20 * 1024 * 1024;

    storePartialTransfer(partials, 'old', partial('video-old', size));
    storePartialTransfer(partials, 'active', partial('video-active', size), [
      'video-active',
      'video-prefetch',
    ]);
    storePartialTransfer(partials, 'prefetch', partial('video-prefetch', size), [
      'video-active',
      'video-prefetch',
    ]);
    expect(totalReceived(partials)).toBe(60 * 1024 * 1024);

    storePartialTransfer(partials, 'new', partial('video-new', size), [
      'video-active',
      'video-prefetch',
    ]);

    expect(partials.has('old')).toBe(false);
    expect(partials.has('active')).toBe(true);
    expect(partials.has('prefetch')).toBe(true);
    expect(partials.has('new')).toBe(true);
    expect(totalReceived(partials)).toBeLessThanOrEqual(
      PARTIAL_TRANSFER_MAX_BYTES
    );
  });

  it('caps the number of retained entries', () => {
    const partials = new Map<string, PartialTransfer>();

    for (let i = 0; i < PARTIAL_TRANSFER_MAX_ENTRIES + 1; i += 1) {
      storePartialTransfer(partials, `key-${i}`, partial(`video-${i}`, 1));
    }

    expect(partials.size).toBe(PARTIAL_TRANSFER_MAX_ENTRIES);
    expect(partials.has('key-0')).toBe(false);
    expect(partials.has(`key-${PARTIAL_TRANSFER_MAX_ENTRIES}`)).toBe(true);
  });

  it('keeps the byte cap even when only protected partials remain', () => {
    const partials = new Map<string, PartialTransfer>();
    const size = Math.floor(PARTIAL_TRANSFER_MAX_BYTES * 0.75);

    storePartialTransfer(partials, 'active', partial('video-active', size), [
      'video-active',
    ]);
    storePartialTransfer(partials, 'prefetch', partial('video-prefetch', size), [
      'video-active',
      'video-prefetch',
    ]);

    expect(partials.has('active')).toBe(false);
    expect(partials.has('prefetch')).toBe(true);
    expect(totalReceived(partials)).toBeLessThanOrEqual(
      PARTIAL_TRANSFER_MAX_BYTES
    );
  });
});
