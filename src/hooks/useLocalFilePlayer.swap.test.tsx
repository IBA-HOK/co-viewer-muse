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
