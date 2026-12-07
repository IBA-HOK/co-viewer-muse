/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRoomSync } from './useRoomSync';
import { useVoiceChat } from './useVoiceChat';
import type { UsePeerResult } from './usePeer';
import type { Participant } from '../types';

// jsdom has no AudioWorkletNode; the noise-suppressor module subclasses it at import time.
vi.mock('@sapphi-red/web-noise-suppressor', () => ({
  RnnoiseWorkletNode: class {},
  loadRnnoise: vi.fn(() => Promise.reject(new Error('rnnoise unavailable'))),
}));

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  'mediaDevices'
);

class FakeAudioNode {
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeAudioContext {
  state = 'running';
  destination = {};
  resume = vi.fn(() => Promise.resolve());
  close = vi.fn(() => Promise.resolve());
  createGain() {
    return Object.assign(new FakeAudioNode(), { gain: { value: 1 } });
  }
  createMediaStreamSource() {
    return new FakeAudioNode();
  }
  createMediaStreamDestination() {
    return Object.assign(new FakeAudioNode(), {
      stream: {
        getTracks: () => [],
        getAudioTracks: () => [],
      },
    });
  }
  createAnalyser() {
    return Object.assign(new FakeAudioNode(), {
      fftSize: 256,
      getByteTimeDomainData: vi.fn((buf: Uint8Array) => buf.fill(128)),
    });
  }
}

function makeVoicePeer(myId: string): UsePeerResult {
  return {
    isHost: true,
    myId,
    roomId: 'room',
    connected: true,
    broadcast: vi.fn(),
    sendTo: vi.fn(),
    callPeer: vi.fn(() => null),
    onCall: vi.fn(),
    reconnect: vi.fn(),
  } as unknown as UsePeerResult;
}

function participant(peerId: string, isHost = false): Participant {
  return {
    peerId,
    name: isHost ? 'Host' : peerId,
    isHost,
    role: isHost ? 'Host' : 'Viewer',
  };
}

function mountHost(myId = 'host-1') {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: true,
      myId,
      connected: true,
      myName: 'Host',
      broadcast,
      sendTo,
    })
  );
  return { result, broadcast, sendTo };
}

function mountGuest(myId = 'guest-1', hostPeerId?: string) {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: false,
      myId,
      connected: true,
      myName: 'Guest',
      broadcast,
      sendTo,
      ...(hostPeerId ? { hostPeerId } : {}),
    })
  );
  return { result, broadcast, sendTo };
}

function seedParticipants(
  result: ReturnType<typeof mountGuest>['result'],
  participants: Participant[],
  fromPeerId = 'host-1'
) {
  act(() => {
    result.current.handleIncoming(
      { type: 'PARTICIPANTS', participants, senderId: fromPeerId },
      fromPeerId
    );
  });
}

describe('useRoomSync · VC_PEER attribution', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    } else {
      delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it('host ignores a forged sender and does not relay it', () => {
    const { result, broadcast } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'evil-1',
          inVc: true,
          senderId: 'evil-1',
        },
        'viewer-1'
      );
    });

    expect(result.current.vcPeers.has('evil-1')).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('host rejects a guest adding a different peer and relays only sanitized self-reports', () => {
    const { result, broadcast } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'evil-1',
          inVc: true,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });
    expect(result.current.vcPeers.has('evil-1')).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-1',
          inVc: true,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });

    expect(result.current.vcPeers.has('viewer-1')).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith({
      type: 'VC_PEER',
      peerId: 'viewer-1',
      inVc: true,
      senderId: 'host-1',
    });
  });

  it('host rejects a guest removing another peer from the call', () => {
    const { result, broadcast } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
      result.current.onGuestJoined('viewer-2', 'Viewer');
    });
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-2',
          inVc: true,
          senderId: 'viewer-2',
        },
        'viewer-2'
      );
    });
    expect(result.current.vcPeers.has('viewer-2')).toBe(true);
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-2',
          inVc: false,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });

    expect(result.current.vcPeers.has('viewer-2')).toBe(true);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('host still applies its own departure for a removed guest', () => {
    const { result, broadcast } = mountHost();
    act(() => {
      result.current.onGuestJoined('viewer-1', 'Viewer');
    });
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-1',
          inVc: true,
          senderId: 'viewer-1',
        },
        'viewer-1'
      );
    });
    // Simulate the roster update that precedes onGuestLeft's VC cleanup
    // without already dropping viewer-1 from vcPeers, so the departure below
    // must be applied by handleIncoming rather than passing vacuously.
    act(() => {
      result.current.handleIncoming(
        {
          type: 'PARTICIPANTS',
          participants: [participant('host-1', true)],
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    expect(
      result.current.participants.some((p) => p.peerId === 'viewer-1')
    ).toBe(false);
    expect(result.current.vcPeers.has('viewer-1')).toBe(true);
    broadcast.mockClear();

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'viewer-1',
          inVc: false,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(result.current.vcPeers.has('viewer-1')).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('guest ignores arbitrary peers but accepts host authority updates', () => {
    const { result } = mountGuest('guest-1', 'host-1');
    seedParticipants(result, [
      participant('host-1', true),
      participant('guest-1'),
      participant('guest-2'),
    ]);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'evil-1',
          inVc: true,
          senderId: 'evil-1',
        },
        'evil-1'
      );
    });
    expect(result.current.vcPeers.has('evil-1')).toBe(false);

    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'guest-2',
          inVc: true,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    expect(result.current.vcPeers.has('guest-2')).toBe(true);
  });

  it('guest accepts host authority cleanup for a peer missing from the roster', () => {
    const { result } = mountGuest('guest-1', 'host-1');
    seedParticipants(result, [
      participant('host-1', true),
      participant('guest-1'),
      participant('left-peer'),
    ]);
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'left-peer',
          inVc: true,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    expect(result.current.vcPeers.has('left-peer')).toBe(true);

    seedParticipants(result, [
      participant('host-1', true),
      participant('guest-1'),
    ]);
    act(() => {
      result.current.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'left-peer',
          inVc: false,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    expect(result.current.vcPeers.has('left-peer')).toBe(false);
  });

  it('never calls callPeer for a forged VC_PEER rejected by the host', async () => {
    const track = {
      kind: 'audio',
      enabled: true,
      readyState: 'live',
      stop: vi.fn(),
    } as unknown as MediaStreamTrack;
    const localStream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(() => Promise.resolve(localStream)) },
    });
    vi.stubGlobal(
      'AudioContext',
      FakeAudioContext as unknown as typeof AudioContext
    );

    const peer = makeVoicePeer('host-1');
    const broadcast = vi.fn();
    const sendTo = vi.fn();
    const { result } = renderHook(() => {
      const roomSync = useRoomSync({
        isHost: true,
        myId: 'host-1',
        connected: true,
        myName: 'Host',
        broadcast,
        sendTo,
      });
      const voice = useVoiceChat({
        peer,
        roomSync,
        isHost: true,
        myId: 'host-1',
      });
      return { roomSync, voice };
    });

    await act(async () => {
      await result.current.voice.hostStart();
    });
    expect(result.current.voice.inVc).toBe(true);
    act(() => {
      result.current.roomSync.onGuestJoined('viewer-1', 'Viewer');
      result.current.roomSync.onGuestJoined('guest-1', 'Guest');
    });
    peer.callPeer.mockClear();

    act(() => {
      result.current.roomSync.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'evil-1',
          inVc: true,
          senderId: 'evil-1',
        },
        'viewer-1'
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.roomSync.vcPeers.has('evil-1')).toBe(false);
    expect(peer.callPeer).not.toHaveBeenCalledWith('evil-1', expect.anything());
    expect(peer.callPeer).not.toHaveBeenCalled();

    // The same mesh effect does initiate the call once a legitimate
    // self-report is accepted, so the assertion above is not vacuous.
    act(() => {
      result.current.roomSync.handleIncoming(
        {
          type: 'VC_PEER',
          peerId: 'guest-1',
          inVc: true,
          senderId: 'guest-1',
        },
        'guest-1'
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(peer.callPeer).toHaveBeenCalledWith(
      'guest-1',
      expect.anything()
    );
  });

});
