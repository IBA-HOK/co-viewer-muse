/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { LocalPlayerEvent } from '../types';
import { useLocalFilePlayer, type UseLocalFilePlayerResult } from './useLocalFilePlayer';

let latest: UseLocalFilePlayerResult | null = null;

function Harness(props: {
  isRemoteSyncingRef: MutableRefObject<boolean>;
  onLocalEvent: (e: LocalPlayerEvent) => void;
}) {
  const local = useLocalFilePlayer({
    isRemoteSyncingRef: props.isRemoteSyncingRef,
    onLocalEvent: props.onLocalEvent,
    resolveUrl: () => 'blob:seek-test',
  });
  latest = local;
  return <video ref={local.mediaRef} data-testid="local-video" />;
}

function setMediaState(el: HTMLVideoElement, state: Record<string, unknown>) {
  for (const [key, value] of Object.entries(state)) {
    Object.defineProperty(el, key, { configurable: true, writable: true, value });
  }
}

describe('useLocalFilePlayer · SEEK vs command suppression', () => {
  beforeEach(() => {
    latest = null;
    vi.useFakeTimers();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(
      () => new Promise<void>(() => {})
    );
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not swallow a user seek with play/pause command echo suppression', () => {
    const isRemoteSyncingRef = { current: false } as MutableRefObject<boolean>;
    const onLocalEvent = vi.fn<(e: LocalPlayerEvent) => void>();
    const view = render(
      <Harness isRemoteSyncingRef={isRemoteSyncingRef} onLocalEvent={onLocalEvent} />
    );
    const video = view.getByTestId('local-video') as HTMLVideoElement;
    setMediaState(video, { currentTime: 0, readyState: 4, paused: true, ended: false });

    act(() => latest!.loadMedia('local-id'));
    act(() => video.dispatchEvent(new Event('loadedmetadata')));
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    onLocalEvent.mockClear();

    // A remote play() arms commandSuppressRef, but its `play` event has not
    // arrived yet (still loading / autoplay prompt), leaving suppression armed.
    isRemoteSyncingRef.current = true;
    act(() => latest!.play());
    isRemoteSyncingRef.current = false;

    setMediaState(video, { currentTime: 42 });
    act(() => {
      video.dispatchEvent(new Event('seeking'));
      video.dispatchEvent(new Event('seeked'));
    });

    expect(onLocalEvent).toHaveBeenCalledTimes(1);
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'SEEK',
      currentTime: 42,
    });
  });
});
