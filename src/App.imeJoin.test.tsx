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

import App from './App';

const originalLocation = window.location;

describe('App · room join IME guard', () => {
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

  function renderJoinInput(): HTMLInputElement {
    render(<App />);
    return screen.getByPlaceholderText(
      '招待URL または ルームID'
    ) as HTMLInputElement;
  }

  it('does not navigate while the IME is composing', () => {
    const input = renderJoinInput();
    fireEvent.change(input, { target: { value: 'room-123' } });

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

    expect(window.location.href).toBe('http://localhost/');
  });

  it('does not navigate on an Enter reported as keyCode 229', () => {
    const input = renderJoinInput();
    fireEvent.change(input, { target: { value: 'room-123' } });

    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });

    expect(window.location.href).toBe('http://localhost/');
  });

  it('joins on a normal Enter', () => {
    const input = renderJoinInput();
    fireEvent.change(input, { target: { value: 'room-123' } });

    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });

    expect(window.location.href).toBe('?room=room-123');
  });
});
