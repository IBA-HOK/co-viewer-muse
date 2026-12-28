/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import type { LocalPlayerEvent } from '../types';
import { useYouTubePlayer, type UseYouTubePlayerResult } from './useYouTubePlayer';

const PLAYER_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

interface FakeEvents {
  onReady?: (e: { target: unknown; data: number }) => void;
  onStateChange?: (e: { target: unknown; data: number }) => void;
  onError?: (e: { data: number }) => void;
}

class FakePlayer {
  currentTime = 0;
  seekTo = vi.fn((seconds: number) => {
    this.currentTime = seconds;
  });
  loadVideoById = vi.fn((videoId: string, startSeconds?: number) => {
    if (typeof startSeconds === 'number') this.currentTime = startSeconds;
    void videoId;
  });
  cueVideoById = vi.fn((_videoId: string, startSeconds?: number) => {
    if (typeof startSeconds === 'number') this.currentTime = startSeconds;
  });
  playVideo = vi.fn();
  pauseVideo = vi.fn();
  setVolume = vi.fn();
  getVolume = vi.fn(() => 100);
  destroy = vi.fn();
  readonly events: FakeEvents;

  constructor(_el: HTMLElement, options: { events?: FakeEvents }) {
    this.events = options.events ?? {};
  }

  getCurrentTime() {
    return this.currentTime;
  }

  emitReady() {
    this.events.onReady?.({ target: this, data: 0 });
  }

  emitState(state: number) {
    this.events.onStateChange?.({ target: this, data: state });
  }
}

let player: FakePlayer | null = null;
let latest: UseYouTubePlayerResult | null = null;

function installYouTubeStub() {
  player = null;
  latest = null;
  (window as unknown as { YT?: unknown }).YT = {
    Player: function PlayerMock(el: HTMLElement, options: { events?: FakeEvents }) {
      player = new FakePlayer(el, options);
      return player;
    },
    PlayerState: PLAYER_STATE,
  };
}

function Harness(props: {
  isRemoteSyncingRef: MutableRefObject<boolean>;
  onLocalEvent: (e: LocalPlayerEvent) => void;
}) {
  const yt = useYouTubePlayer({
    isRemoteSyncingRef: props.isRemoteSyncingRef,
    onLocalEvent: props.onLocalEvent,
  });
  latest = yt;
  return <div ref={yt.containerRef} />;
}

async function mountReadyHook() {
  const isRemoteSyncingRef = { current: false } as MutableRefObject<boolean>;
  const onLocalEvent = vi.fn<(e: LocalPlayerEvent) => void>();
  const view = render(
    <Harness isRemoteSyncingRef={isRemoteSyncingRef} onLocalEvent={onLocalEvent} />
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(player).not.toBeNull();
  act(() => {
    player!.emitReady();
  });
  expect(latest?.ready).toBe(true);
  const result = {
    get current(): UseYouTubePlayerResult {
      if (!latest) throw new Error('hook not mounted');
      return latest;
    },
  };
  return { result, onLocalEvent, isRemoteSyncingRef, unmount: view.unmount };
}

beforeEach(() => {
  vi.useFakeTimers();
  installYouTubeStub();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as { YT?: unknown }).YT;
  latest = null;
});

describe('useYouTubePlayer · native seek-bar detection', () => {
  it('emits SEEK (not PLAY) when the user drags the YouTube seek bar forward while playing', async () => {
    const { result, onLocalEvent } = await mountReadyHook();
    act(() => result.current.loadMedia('aaaaaaaaaaa'));
    player!.currentTime = 10;
    act(() => player!.emitState(PLAYER_STATE.PLAYING));
    expect(onLocalEvent).toHaveBeenCalledWith({ kind: 'PLAY', currentTime: 10 });
    onLocalEvent.mockClear();

    // Baseline sample during normal playback.
    player!.currentTime = 10.2;
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onLocalEvent).not.toHaveBeenCalled();

    // User drags the iframe's own seek bar (controls: 1) to 120s.
    player!.currentTime = 120;
    act(() => player!.emitState(PLAYER_STATE.BUFFERING));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    player!.currentTime = 120.3;
    act(() => player!.emitState(PLAYER_STATE.PLAYING));

    expect(onLocalEvent).toHaveBeenCalledTimes(1);
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'SEEK',
      currentTime: 120,
    });
  });

  it('emits SEEK on a backward jump even when YouTube fires no state change', async () => {
    const { result, onLocalEvent } = await mountReadyHook();
    act(() => result.current.loadMedia('aaaaaaaaaaa'));
    player!.currentTime = 100;
    act(() => player!.emitState(PLAYER_STATE.PLAYING));
    onLocalEvent.mockClear();

    player!.currentTime = 100.2;
    act(() => {
      vi.advanceTimersByTime(200);
    });

    // Seek inside the buffered range: playhead jumps back without a state change.
    player!.currentTime = 40;
    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(onLocalEvent).toHaveBeenCalledTimes(1);
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'SEEK',
      currentTime: 40,
    });
  });

  it('emits SEEK instead of PAUSE when the user seeks while paused', async () => {
    const { result, onLocalEvent } = await mountReadyHook();
    act(() => result.current.loadMedia('aaaaaaaaaaa'));
    player!.currentTime = 12.5;
    act(() => player!.emitState(PLAYER_STATE.PAUSED));
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'PAUSE',
      currentTime: 12.5,
    });
    onLocalEvent.mockClear();

    player!.currentTime = 80;
    act(() => player!.emitState(PLAYER_STATE.BUFFERING));
    act(() => {
      vi.advanceTimersByTime(250);
    });
    act(() => player!.emitState(PLAYER_STATE.PAUSED));

    expect(onLocalEvent).toHaveBeenCalledTimes(1);
    expect(onLocalEvent).toHaveBeenCalledWith({
      kind: 'SEEK',
      currentTime: 80,
    });
  });

  it('does not report normal playback progress or a stalled playhead as SEEK', async () => {
    const { result, onLocalEvent } = await mountReadyHook();
    act(() => result.current.loadMedia('aaaaaaaaaaa'));
    player!.currentTime = 5;
    act(() => player!.emitState(PLAYER_STATE.PLAYING));
    onLocalEvent.mockClear();

    // 5s of smooth playback.
    for (let i = 0; i < 25; i += 1) {
      player!.currentTime += 0.2;
      act(() => {
        vi.advanceTimersByTime(200);
      });
    }
    // 4s stall where getCurrentTime() freezes while still PLAYING / BUFFERING.
    act(() => player!.emitState(PLAYER_STATE.BUFFERING));
    for (let i = 0; i < 20; i += 1) {
      act(() => {
        vi.advanceTimersByTime(200);
      });
    }

    expect(onLocalEvent).not.toHaveBeenCalled();
  });

  it('does not emit a SEEK or PLAY echo for a programmatic seek even after isRemoteSyncingRef clears', async () => {
    const { result, onLocalEvent, isRemoteSyncingRef } = await mountReadyHook();
    act(() => result.current.loadMedia('aaaaaaaaaaa'));
    player!.currentTime = 10;
    act(() => player!.emitState(PLAYER_STATE.PLAYING));
    onLocalEvent.mockClear();

    // Remote command applied while the 400ms loop-prevention flag is up.
    isRemoteSyncingRef.current = true;
    act(() => result.current.seekTo(90));
    act(() => player!.emitState(PLAYER_STATE.BUFFERING));
    // Remote sync flag expires while YouTube is still seeking/buffering.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    isRemoteSyncingRef.current = false;

    player!.currentTime = 90.2;
    act(() => player!.emitState(PLAYER_STATE.PLAYING));
    act(() => {
      vi.advanceTimersByTime(600);
    });

    expect(onLocalEvent).not.toHaveBeenCalled();
  });

  it('does not emit a SEEK or PAUSE echo when a programmatic seek runs on a paused player', async () => {
    const { result, onLocalEvent } = await mountReadyHook();
    act(() => result.current.loadMedia('aaaaaaaaaaa'));
    player!.currentTime = 10;
    act(() => player!.emitState(PLAYER_STATE.PAUSED));
    onLocalEvent.mockClear();

    act(() => result.current.seekTo(60));
    act(() => player!.emitState(PLAYER_STATE.BUFFERING));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    player!.currentTime = 60;
    act(() => player!.emitState(PLAYER_STATE.PAUSED));

    expect(onLocalEvent).not.toHaveBeenCalled();
  });
});
