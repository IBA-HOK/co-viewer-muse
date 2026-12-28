/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { LocalPlayerEvent } from '../types';
import {
  useNiconicoPlayer,
  type UseNiconicoPlayerResult,
} from './useNiconicoPlayer';

const NICO_ORIGIN = 'https://embed.nicovideo.jp';

const STATUS = {
  BUFFERING: 1,
  PLAYING: 2,
  PAUSED: 3,
  ENDED: 4,
} as const;

let latest: UseNiconicoPlayerResult | null = null;

function Harness(props: {
  isRemoteSyncingRef: MutableRefObject<boolean>;
  onLocalEvent: (e: LocalPlayerEvent) => void;
}) {
  const nico = useNiconicoPlayer({
    isRemoteSyncingRef: props.isRemoteSyncingRef,
    onLocalEvent: props.onLocalEvent,
  });
  latest = nico;
  return <div ref={nico.containerRef} />;
}

function mountHook() {
  vi.useFakeTimers();
  const isRemoteSyncingRef = { current: false } as MutableRefObject<boolean>;
  const onLocalEvent = vi.fn<(e: LocalPlayerEvent) => void>();
  const view = render(
    <Harness isRemoteSyncingRef={isRemoteSyncingRef} onLocalEvent={onLocalEvent} />
  );
  act(() => latest!.loadMedia('sm123456'));
  const iframe = view.container.querySelector('iframe');
  if (!iframe) throw new Error('niconico iframe not mounted');
  const playerId = new URL(iframe.src).searchParams.get('playerId');

  const emitEvent = (eventName: string, data?: Record<string, unknown>) => {
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: NICO_ORIGIN,
          data: {
            sourceConnectorType: 0,
            playerId,
            eventName,
            data,
          },
        })
      );
    });
  };

  const emitStatus = (playerStatus: number) =>
    emitEvent('playerStatusChange', { playerStatus });
  const emitSeekStatus = (seekStatus: number) =>
    emitEvent('seekStatusChange', { seekStatus });
  const emitTimeMs = (currentTime: number) =>
    emitEvent('playerMetadataChange', { currentTime });

  return {
    result: {
      get current(): UseNiconicoPlayerResult {
        if (!latest) throw new Error('hook not mounted');
        return latest;
      },
    },
    onLocalEvent,
    isRemoteSyncingRef,
    emitEvent,
    emitStatus,
    emitSeekStatus,
    emitTimeMs,
    unmount: view.unmount,
  };
}

afterEach(() => {
  latest = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useNiconicoPlayer · native seek detection', () => {
  it('emits SEEK at the completed position after a native seek-bar drag and not PLAY/PAUSE', () => {
    const { onLocalEvent, emitEvent, emitStatus, emitSeekStatus, emitTimeMs } =
      mountHook();
    emitEvent('loadComplete');
    emitStatus(STATUS.PLAYING);
    onLocalEvent.mockClear();

    // Dragging (1) -> seeking (2) -> NOT_SEEK (0), with status updates interleaved.
    emitSeekStatus(1);
    emitTimeMs(12_000);
    emitSeekStatus(2);
    emitStatus(STATUS.BUFFERING);
    emitTimeMs(45_000);
    emitSeekStatus(0);
    emitStatus(STATUS.PLAYING);

    // Debounce lets the trailing playerMetadataChange position settle.
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(onLocalEvent).toHaveBeenCalledTimes(1);
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'SEEK',
      currentTime: 45,
    });
  });

  it('reads a playerMetadataChange arriving right after seekStatus=0 within the debounce window', () => {
    const { onLocalEvent, emitEvent, emitStatus, emitSeekStatus, emitTimeMs } =
      mountHook();
    emitEvent('loadComplete');
    emitStatus(STATUS.PLAYING);
    onLocalEvent.mockClear();

    emitSeekStatus(1);
    emitSeekStatus(0);
    emitTimeMs(77_500);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(onLocalEvent).toHaveBeenCalledTimes(1);
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'SEEK',
      currentTime: 77.5,
    });
  });

  it('supports seekStatus delivered via statusChange and does not PAUSE the room when seeking while paused', () => {
    const { onLocalEvent, emitEvent, emitStatus, emitTimeMs } = mountHook();
    emitEvent('loadComplete');
    emitStatus(STATUS.PAUSED);
    onLocalEvent.mockClear();

    emitEvent('statusChange', { seekStatus: 1, playerStatus: STATUS.PAUSED });
    emitEvent('statusChange', { seekStatus: 2, playerStatus: STATUS.PAUSED });
    // Repeated delivery of the same seekStatus via statusChange is ignored.
    emitEvent('statusChange', { seekStatus: 2, playerStatus: STATUS.PAUSED });
    emitStatus(STATUS.PAUSED);
    emitTimeMs(90_000);
    emitEvent('statusChange', { seekStatus: 0, playerStatus: STATUS.PAUSED });

    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(onLocalEvent).toHaveBeenCalledTimes(1);
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'SEEK',
      currentTime: 90,
    });
  });

  it('does not emit a SEEK or PLAY echo for a programmatic controller.seekTo', () => {
    const { result, onLocalEvent, emitEvent, emitStatus, emitSeekStatus, emitTimeMs } =
      mountHook();
    emitEvent('loadComplete');
    emitStatus(STATUS.PLAYING);
    onLocalEvent.mockClear();

    act(() => result.current.seekTo(60));
    emitStatus(STATUS.BUFFERING);
    emitSeekStatus(2);
    emitTimeMs(60_000);
    emitSeekStatus(0);
    emitStatus(STATUS.PLAYING);
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(onLocalEvent).not.toHaveBeenCalled();
  });

  it('resumes normal PLAY/PAUSE reporting after a seek completes', () => {
    const { onLocalEvent, emitEvent, emitStatus, emitSeekStatus, emitTimeMs } =
      mountHook();
    emitEvent('loadComplete');
    emitStatus(STATUS.PLAYING);
    onLocalEvent.mockClear();

    emitSeekStatus(1);
    emitSeekStatus(0);
    emitTimeMs(20_000);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    onLocalEvent.mockClear();

    emitStatus(STATUS.PAUSED);
    emitStatus(STATUS.PLAYING);
    expect(onLocalEvent).toHaveBeenCalledTimes(2);
    expect(onLocalEvent).toHaveBeenNthCalledWith(1, {
      kind: 'PAUSE',
      currentTime: 20,
    });
    expect(onLocalEvent).toHaveBeenNthCalledWith(2, {
      kind: 'PLAY',
      currentTime: 20,
    });
  });
});
