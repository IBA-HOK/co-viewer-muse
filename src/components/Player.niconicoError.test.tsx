/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useEffect, useRef, type MutableRefObject } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { Player, type PlayerProps } from './Player';
import type { LocalPlayerEvent, PlayerController } from '../types';
import { useNiconicoPlayer, type UseNiconicoPlayerResult } from '../hooks/useNiconicoPlayer';

vi.mock('../hooks/useNiconicoPlayer', () => ({
  useNiconicoPlayer: vi.fn(),
}));

const mockedUseNiconicoPlayer = vi.mocked(useNiconicoPlayer);

const ERROR = {
  code: 'possibly_deleted_video',
  title: 'この動画は再生できません（削除・非公開・限定公開の可能性）',
  detail:
    '削除されたか、非公開・限定公開に設定されている可能性があります。ニコニコで直接開いて視聴できるか確認してください。',
};

let reloadMedia: ReturnType<typeof vi.fn>;
let loadMedia: ReturnType<typeof vi.fn>;
let setLowBandwidthMode: ReturnType<typeof vi.fn>;
let error: typeof ERROR | null;
let shouldCreateIframe: boolean;

/**
 * Minimal useNiconicoPlayer double that keeps a real iframe in the returned
 * container ref, so the test can assert the DOM node survives audioOnly
 * toggles (the real hook creates the iframe once and only changes CSS).
 */
function useNiconicoPlayerMock(): UseNiconicoPlayerResult {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!shouldCreateIframe) return;
    const container = containerRef.current;
    if (!container || container.querySelector('iframe')) return;
    const iframe = document.createElement('iframe');
    iframe.src = 'https://embed.nicovideo.jp/watch/sm9?jsapi=1';
    container.appendChild(iframe);
  }, []);

  return {
    containerRef,
    ready: false,
    error,
    insecureContext: false,
    loadMedia,
    reloadMedia,
    play: vi.fn(),
    pause: vi.fn(),
    seekTo: vi.fn(),
    getCurrentTime: () => 0,
    getIsPlaying: () => false,
    setVolume: vi.fn(),
    getVolume: () => 100,
    setLowBandwidthMode,
    lowBandwidthMode: false,
  } as unknown as UseNiconicoPlayerResult;
}

function renderPlayer(overrides: Partial<PlayerProps> = {}) {
  const controllerRef = { current: null } as MutableRefObject<PlayerController | null>;
  const isRemoteSyncingRef = { current: false } as MutableRefObject<boolean>;
  const reportLocalEvent = vi.fn<(e: LocalPlayerEvent) => void>();
  const props: PlayerProps = {
    platform: 'niconico',
    videoId: 'sm9',
    canControl: true,
    isHost: true,
    controllerRef,
    isRemoteSyncingRef,
    reportLocalEvent,
    driveMode: true,
    audioOnly: true,
    ...overrides,
  };
  const view = render(<Player {...props} />);
  return { ...view, props, controllerRef };
}

beforeEach(() => {
  reloadMedia = vi.fn();
  loadMedia = vi.fn();
  setLowBandwidthMode = vi.fn();
  error = ERROR;
  shouldCreateIframe = false;
  mockedUseNiconicoPlayer.mockImplementation(useNiconicoPlayerMock);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('Player · Niconico AUDIO ONLY error recovery', () => {
  it('shows the title, detail, watch link and reload action, and reloads once', () => {
    renderPlayer();

    expect(screen.getByText(ERROR.title)).toBeTruthy();
    expect(screen.getByText(ERROR.detail)).toBeTruthy();

    const link = screen.getByRole('link', { name: /ニコニコで開く/ });
    expect(link.getAttribute('href')).toContain('sm9');

    reloadMedia.mockClear();
    loadMedia.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }));
    expect(reloadMedia).toHaveBeenCalledTimes(1);
    expect(loadMedia).not.toHaveBeenCalled();
  });

  it('falls back to loadMedia when the controller has no reloadMedia', () => {
    reloadMedia = undefined as unknown as ReturnType<typeof vi.fn>;
    renderPlayer();

    loadMedia.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }));
    expect(loadMedia).toHaveBeenCalledTimes(1);
    expect(loadMedia).toHaveBeenCalledWith('sm9');
  });

  it('hides the reload action when there is no videoId', () => {
    renderPlayer({ videoId: null });

    expect(screen.getByText(ERROR.title)).toBeTruthy();
    expect(screen.getByRole('link', { name: /ニコニコで開く/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '再読み込み' })).toBeNull();
  });

  it('keeps the same iframe when audioOnly is toggled off and still shows the error', () => {
    shouldCreateIframe = true;
    const { rerender, props } = renderPlayer();

    const iframe = document.querySelector('iframe');
    expect(iframe).not.toBeNull();
    const src = iframe!.getAttribute('src');

    expect(screen.getByText(ERROR.title)).toBeTruthy();
    expect(screen.getByText(ERROR.detail)).toBeTruthy();

    rerender(<Player {...props} audioOnly={false} />);

    expect(document.querySelector('iframe')).toBe(iframe);
    expect(iframe!.getAttribute('src')).toBe(src);
    expect(screen.getByText(ERROR.title)).toBeTruthy();
    expect(screen.getByText(ERROR.detail)).toBeTruthy();
    expect(screen.getByRole('link', { name: /ニコニコで開く/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '再読み込み' })).toBeTruthy();
  });
});
