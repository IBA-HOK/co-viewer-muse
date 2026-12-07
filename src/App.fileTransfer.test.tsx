/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { UseFileTransferOptions } from './hooks/useFileTransfer';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  sendTo: vi.fn(),
  peerTransport: null as unknown as Record<string, unknown>,
  mqttTransport: null as unknown as Record<string, unknown>,
  mqttOptions: null as unknown as { enabled?: boolean },
  transferOptions: [] as UseFileTransferOptions[],
  playerProps: null as unknown as { localTransferEnabled?: boolean } | null,
}));

vi.mock('./hooks/usePeer', () => ({
  usePeer: () => mocks.peerTransport,
}));

vi.mock('./transport/mqtt', () => ({
  useMqttTransport: (options: { enabled?: boolean }) => {
    mocks.mqttOptions = options;
    return mocks.mqttTransport;
  },
}));

vi.mock('./hooks/useFileTransfer', () => ({
  useFileTransfer: (options: UseFileTransferOptions) => {
    mocks.transferOptions.push(options);
    return {
      status: { phase: 'idle' },
      previewStatus: { phase: 'idle' },
      prefetchStatus: { phase: 'idle' },
      retry: vi.fn(),
      cancel: vi.fn(),
    };
  },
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

vi.mock('./components/Player', () => ({
  Player: (props: { localTransferEnabled?: boolean }) => {
    mocks.playerProps = props;
    return null;
  },
}));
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

function makeTransport(topology: 'star' | 'bus', connected = true) {
  return {
    isHost: true,
    myId: 'host-1',
    roomId: 'room-1',
    connected,
    topology,
    broadcast: mocks.broadcast,
    sendTo: mocks.sendTo,
    reconnect: vi.fn(),
    callPeer: vi.fn(() => null),
    onCall: vi.fn(),
  };
}

function latestTransferEnabled(): boolean | undefined {
  return mocks.transferOptions[mocks.transferOptions.length - 1]?.enabled;
}

describe('App · file transfer follows the selected sync transport', () => {
  const originalTransport = import.meta.env.VITE_TRANSPORT;

  beforeEach(() => {
    localStorage.setItem('co-viewer:nickname', 'Host');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    vi.useFakeTimers();
    mocks.broadcast.mockReset();
    mocks.sendTo.mockReset();
    mocks.transferOptions = [];
    mocks.playerProps = null;
    mocks.mqttOptions = null;
    mocks.peerTransport = makeTransport('star');
    mocks.mqttTransport = makeTransport('bus', false);
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'mqtt';
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = originalTransport;
  });

  it('enables file transfer after MQTT falls back to the PeerJS star transport', () => {
    render(<App />);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    expect(mocks.mqttOptions?.enabled).toBe(false);
    expect(latestTransferEnabled()).toBe(true);
    expect(mocks.playerProps?.localTransferEnabled).toBe(true);
  });

  it('keeps file transfer disabled while MQTT is connected on the bus', () => {
    mocks.mqttTransport = makeTransport('bus', true);

    render(<App />);

    expect(latestTransferEnabled()).toBe(false);
    expect(mocks.playerProps?.localTransferEnabled).toBe(false);
  });

  it('keeps file transfer enabled for the PeerJS star transport', () => {
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';

    render(<App />);

    expect(latestTransferEnabled()).toBe(true);
    expect(mocks.playerProps?.localTransferEnabled).toBe(true);
  });
});
