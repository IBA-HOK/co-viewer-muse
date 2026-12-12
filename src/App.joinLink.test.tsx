/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { UseRoomSyncResult } from './hooks/useRoomSync';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  sendTo: vi.fn(),
  transport: null as unknown as Record<string, unknown>,
  roomSync: null as unknown as UseRoomSyncResult | null,
}));

vi.mock('./hooks/usePeer', () => ({
  usePeer: () => mocks.transport,
}));

vi.mock('./transport/mqtt', () => ({
  useMqttTransport: () => mocks.transport,
}));

vi.mock('./hooks/useVoiceChat', () => ({
  useVoiceChat: () => ({
    audioLevels: {},
    localLevel: 0,
    muted: false,
    deafened: false,
    inVc: false,
    joining: false,
    start: vi.fn(),
    stop: vi.fn(),
    toggleMute: vi.fn(),
    toggleDeafen: vi.fn(),
    isMuted: false,
    isDeafened: false,
  }),
}));

vi.mock('./hooks/useRoomSync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hooks/useRoomSync')>();
  return {
    ...actual,
    useRoomSync: (opts: Parameters<typeof actual.useRoomSync>[0]) => {
      const result = actual.useRoomSync(opts);
      mocks.roomSync = result;
      return result;
    },
  };
});

vi.mock('./components/Player', () => ({ Player: () => null }));
vi.mock('./components/QueuePanel', () => ({ default: () => null }));
vi.mock('./components/ChatPanel', () => ({ default: () => null }));
vi.mock('./components/ParticipantList', () => ({ default: () => null }));
vi.mock('./components/VoiceChatPanel', () => ({ default: () => null }));
vi.mock('./components/BrowserPanel', () => ({ default: () => null }));
vi.mock('./components/LocalFilePanel', () => ({ default: () => null }));
vi.mock('./components/DriveModePanel', () => ({ default: () => null }));
vi.mock('./components/VolumeMixerPanel', () => ({ default: () => null }));
vi.mock('./components/JoinModal', () => ({ default: () => null }));
vi.mock('./components/InviteQRModal', () => ({ default: () => null }));

import App, { extractRoomId } from './App';

const originalLocation = window.location;

describe('extractRoomId', () => {
  it('returns null for invalid percent-encoding instead of throwing', () => {
    expect(() => extractRoomId('https://example.com/?room=abc%')).not.toThrow();
    expect(extractRoomId('https://example.com/?room=abc%')).toBeNull();
    expect(extractRoomId('https://example.com/?room=%E0%A4%A')).toBeNull();
  });

  it('decodes valid invite URLs and keeps raw room IDs', () => {
    expect(extractRoomId('https://example.com/?room=co-viewer-abc-123')).toBe(
      'co-viewer-abc-123'
    );
    expect(extractRoomId('https://example.com/?room=%E3%81%82')).toBe('あ');
    expect(extractRoomId('co-viewer-abc-123')).toBe('co-viewer-abc-123');
  });

  it('returns null for non-invite URLs and empty room values', () => {
    expect(extractRoomId('https://example.com/')).toBeNull();
    expect(extractRoomId('?room=')).toBeNull();
    expect(extractRoomId('https://example.com/?room=%20')).toBeNull();
  });

  it('excludes the fragment from the room ID', () => {
    expect(extractRoomId('https://example.com/?room=abc#frag')).toBe('abc');
  });
});

describe('App · join by invalid link', () => {
  beforeEach(() => {
    localStorage.setItem('co-viewer:nickname', 'Host');
    localStorage.setItem('co-viewer:join-expanded', '1');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    mocks.broadcast.mockReset();
    mocks.sendTo.mockReset();
    mocks.roomSync = null;
    mocks.transport = {
      isHost: false,
      myId: 'guest-1',
      roomId: 'room-1',
      connected: true,
      topology: 'star',
      broadcast: mocks.broadcast,
      sendTo: mocks.sendTo,
      reconnect: vi.fn(),
      callPeer: vi.fn(() => null),
      onCall: vi.fn(),
    };
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...originalLocation,
        href: 'http://localhost/',
        search: '',
      },
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  });

  it('shows joinError and does not navigate for an invalid invite URL', () => {
    render(<App />);
    const input = screen.getByPlaceholderText(
      '招待URL または ルームID'
    ) as HTMLInputElement;

    fireEvent.change(input, {
      target: { value: 'https://example.com/?room=abc%' },
    });
    fireEvent.click(screen.getByRole('button', { name: '参加' }));

    expect(
      screen.getByText('招待URL または ルームIDを確認してください')
    ).toBeTruthy();
    expect(window.location.href).toBe('http://localhost/');
  });

  it('shows joinError for a non-invite URL', () => {
    render(<App />);
    const input = screen.getByPlaceholderText(
      '招待URL または ルームID'
    ) as HTMLInputElement;

    fireEvent.change(input, {
      target: { value: 'https://example.com/' },
    });
    fireEvent.click(screen.getByRole('button', { name: '参加' }));

    expect(
      screen.getByText('招待URL または ルームIDを確認してください')
    ).toBeTruthy();
    expect(window.location.href).toBe('http://localhost/');
  });
});
