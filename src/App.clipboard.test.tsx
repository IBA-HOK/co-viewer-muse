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

const COPY_ERROR = 'コピーできませんでした。QR のURLを選択してコピーしてください';
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');

function setExecCommand(value: unknown) {
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    writable: true,
    value,
  });
}

describe('App · invite copy fallback', () => {
  beforeEach(() => {
    localStorage.setItem('co-viewer:nickname', 'Host');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    mocks.broadcast.mockReset();
    mocks.sendTo.mockReset();
    mocks.roomSync = null;
    mocks.transport = {
      isHost: true,
      myId: 'host-1',
      roomId: 'room-1',
      connected: true,
      topology: 'star',
      broadcast: mocks.broadcast,
      sendTo: mocks.sendTo,
      reconnect: vi.fn(),
      callPeer: vi.fn(() => null),
      onCall: vi.fn(),
    };
    // Simulate a LAN HTTP page: the Clipboard API is not exposed.
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
    if (originalExecCommandDescriptor) {
      Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor);
    } else {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('shows COPIED when the execCommand fallback succeeds', async () => {
    setExecCommand(vi.fn(() => true));
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'INVITE' }));

    expect(await screen.findByText('COPIED')).toBeTruthy();
    expect(screen.queryByText(COPY_ERROR)).toBeNull();
  });

  it('shows an actionable error when both clipboard paths fail', async () => {
    setExecCommand(vi.fn(() => false));
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'INVITE' }));

    expect(await screen.findByText(COPY_ERROR)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(COPY_ERROR);
    expect(screen.queryByText('COPIED')).toBeNull();
  });
});
