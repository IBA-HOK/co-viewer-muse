/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { LocalPlayerEvent } from '../types';
import {
  useLocalFilePlayer,
  type UseLocalFilePlayerResult,
} from './useLocalFilePlayer';

let latest: UseLocalFilePlayerResult | null = null;

function Harness(props: {
  urlRef: MutableRefObject<string>;
  onLocalEvent: (e: LocalPlayerEvent) => void;
}) {
  const local = useLocalFilePlayer({
    isRemoteSyncingRef: { current: false } as MutableRefObject<boolean>,
    onLocalEvent: props.onLocalEvent,
    resolveUrl: (videoId) =>
      videoId === 'local-id-1' ? props.urlRef.current : null,
  });
  latest = local;
  return <video ref={local.mediaRef} data-testid="swap-video" />;
}

function MultiHarness(props: {
  urlsRef: MutableRefObject<Record<string, string>>;
  onLocalEvent: (e: LocalPlayerEvent) => void;
}) {
  const local = useLocalFilePlayer({
    isRemoteSyncingRef: { current: false } as MutableRefObject<boolean>,
    onLocalEvent: props.onLocalEvent,
    resolveUrl: (videoId) => props.urlsRef.current[videoId] ?? null,
  });
  latest = local;
  return <video ref={local.mediaRef} data-testid="multi-video" />;
}

function setMediaState(
  el: HTMLVideoElement,
  state: Partial<{
    currentTime: number;
    readyState: number;
    paused: boolean;
    ended: boolean;
  }>
) {
  for (const [key, value] of Object.entries(state)) {
    Object.defineProperty(el, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  latest = null;
  vi.restoreAllMocks();
});

describe('useLocalFilePlayer · preview -> full-quality swap (#83)', () => {
  it('preserves the playback position and playing state when the URL changes', () => {
    const urlRef = { current: 'blob:preview' };
    const onLocalEvent = vi.fn();
    const view = render(<Harness urlRef={urlRef} onLocalEvent={onLocalEvent} />);
    const video = view.getByTestId('swap-video') as HTMLVideoElement;
    setMediaState(video, {
      currentTime: 0,
      readyState: 4,
      paused: true,
      ended: false,
    });

    act(() => latest!.loadMedia('local-id-1'));
    expect(video.getAttribute('src')).toBe('blob:preview');
    act(() => video.dispatchEvent(new Event('loadedmetadata')));

    // The preview is playing at 75s when the full-quality Blob arrives.
    setMediaState(video, { currentTime: 75, paused: false });
    urlRef.current = 'blob:full';
    act(() => latest!.loadMedia('local-id-1'));

    // A real media element resets the playhead on a new src; emulate that.
    setMediaState(video, { currentTime: 0, paused: true });
    act(() => video.dispatchEvent(new Event('loadedmetadata')));

    expect(video.currentTime).toBe(75);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    // The swap is programmatic: no SEEK/PLAY echo is broadcast.
    expect(onLocalEvent).not.toHaveBeenCalled();
  });

  it('keeps a paused swap paused', () => {
    const urlRef = { current: 'blob:preview' };
    const onLocalEvent = vi.fn();
    const view = render(<Harness urlRef={urlRef} onLocalEvent={onLocalEvent} />);
    const video = view.getByTestId('swap-video') as HTMLVideoElement;
    setMediaState(video, {
      currentTime: 0,
      readyState: 4,
      paused: true,
      ended: false,
    });

    act(() => latest!.loadMedia('local-id-1'));
    act(() => video.dispatchEvent(new Event('loadedmetadata')));
    setMediaState(video, { currentTime: 33, paused: true });

    urlRef.current = 'blob:full';
    act(() => latest!.loadMedia('local-id-1'));
    setMediaState(video, { currentTime: 0, paused: true });
    act(() => video.dispatchEvent(new Event('loadedmetadata')));

    expect(video.currentTime).toBe(33);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });
});

describe('useLocalFilePlayer · different item URL swap', () => {
  it('does not carry the previous item time/playing state into a same-item swap', () => {
    const urlsRef = {
      current: { 'local-a': 'blob:a', 'local-b': 'blob:b' },
    };
    const onLocalEvent = vi.fn();
    const view = render(
      <MultiHarness urlsRef={urlsRef} onLocalEvent={onLocalEvent} />
    );
    const video = view.getByTestId('multi-video') as HTMLVideoElement;
    setMediaState(video, {
      currentTime: 0,
      readyState: 4,
      paused: true,
      ended: false,
    });

    // Item A is at 100s and playing.
    act(() => latest!.loadMedia('local-a'));
    act(() => video.dispatchEvent(new Event('loadedmetadata')));
    setMediaState(video, { currentTime: 100, paused: false });
    act(() => video.dispatchEvent(new Event('timeupdate')));
    act(() => video.dispatchEvent(new Event('play')));

    // Item B is loaded at 0s and paused.
    act(() => latest!.loadMedia('local-b'));
    setMediaState(video, { currentTime: 0, paused: true });
    act(() => video.dispatchEvent(new Event('loadedmetadata')));
    expect(video.currentTime).toBe(0);

    onLocalEvent.mockClear();
    // Only B's URL is replaced (same videoId).
    urlsRef.current = { ...urlsRef.current, 'local-b': 'blob:b2' };
    act(() => latest!.loadMedia('local-b'));
    setMediaState(video, { currentTime: 0, paused: true });
    act(() => video.dispatchEvent(new Event('loadedmetadata')));

    expect(video.currentTime).toBe(0);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    expect(onLocalEvent).not.toHaveBeenCalled();
  });
});
