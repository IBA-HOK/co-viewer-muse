/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { UseRoomSyncResult } from './hooks/useRoomSync';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  sendTo: vi.fn(),
  displayNames: [] as string[],
  transport: null as unknown as Record<string, unknown>,
  roomSync: null as unknown as UseRoomSyncResult | null,
}));

vi.mock('./hooks/usePeer', () => ({
  usePeer: (opts: { displayName?: string }) => {
    if (opts?.displayName) mocks.displayNames.push(opts.displayName);
    return mocks.transport;
  },
}));

vi.mock('./transport/mqtt', () => ({
  useMqttTransport: (opts: { displayName?: string }) => {
    if (opts?.displayName) mocks.displayNames.push(opts.displayName);
    return mocks.transport;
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

describe('App · host nickname rejection', () => {
  beforeEach(() => {
    localStorage.setItem('co-viewer:nickname', 'Host');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    vi.useFakeTimers();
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
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('restores the confirmed host name when a rename duplicates a guest', () => {
    render(<App />);
    expect(mocks.roomSync).not.toBeNull();

    act(() => {
      mocks.roomSync!.onGuestJoined('guest-1', 'Alice');
    });

    const input = document.getElementById('nickname-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Alice' } });
    fireEvent.blur(input);

    expect(input.value).toBe('Host');
    expect(
      mocks.roomSync!.participants.find((p) => p.isHost)?.name
    ).toBe('Host (Host)');
    expect(
      mocks.roomSync!.participants.find((p) => p.peerId === 'guest-1')?.name
    ).toBe('Alice');
  });
});

describe('App · guest nickname rejection', () => {
  beforeEach(() => {
    localStorage.setItem('co-viewer:nickname', 'Bob');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    vi.useFakeTimers();
    mocks.broadcast.mockReset();
    mocks.sendTo.mockReset();
    mocks.displayNames.length = 0;
    mocks.roomSync = null;
    mocks.transport = {
      isHost: false,
      myId: 'guest-1',
      roomId: 'host-1',
      connected: true,
      topology: 'star',
      broadcast: mocks.broadcast,
      sendTo: mocks.sendTo,
      reconnect: vi.fn(),
      callPeer: vi.fn(() => null),
      onCall: vi.fn(),
    };
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('restores the guest name when a rename duplicates a known participant', () => {
    render(<App />);
    expect(mocks.roomSync).not.toBeNull();

    act(() => {
      mocks.roomSync!.handleIncoming(
        {
          type: 'PARTICIPANTS',
          participants: [
            { peerId: 'host-1', name: 'Host (Host)', isHost: true, role: 'Host' },
            { peerId: 'guest-1', name: 'Bob', isHost: false, role: 'Viewer' },
            { peerId: 'guest-2', name: 'Alice', isHost: false, role: 'Viewer' },
          ],
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    const input = document.getElementById('nickname-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Alice' } });
    mocks.broadcast.mockClear();
    fireEvent.blur(input);

    expect(input.value).toBe('Bob');
    expect(
      mocks.roomSync!.participants.find((p) => p.peerId === 'guest-1')?.name
    ).toBe('Bob');
    expect(
      mocks.broadcast.mock.calls.some(
        (call) => (call[0] as { type?: string }).type === 'NAME_UPDATE'
      )
    ).toBe(false);
    expect(mocks.displayNames[mocks.displayNames.length - 1]).not.toBe('Alice');
    expect(mocks.displayNames[mocks.displayNames.length - 1]).toBe('Bob');
  });
});
