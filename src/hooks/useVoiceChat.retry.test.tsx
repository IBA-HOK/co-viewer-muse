import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { MediaConnection } from 'peerjs';
import { useVoiceChat } from './useVoiceChat';
import type { UsePeerResult } from './usePeer';
import type { UseRoomSyncResult } from './useRoomSync';

// jsdom has no AudioWorkletNode; the noise-suppressor module subclasses it at import time.
vi.mock('@sapphi-red/web-noise-suppressor', () => ({
  RnnoiseWorkletNode: class {},
  loadRnnoise: vi.fn(() => Promise.reject(new Error('rnnoise unavailable'))),
}));

function makeTrack() {
  return {
    kind: 'audio',
    enabled: true,
    readyState: 'live',
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
}

function makeStream(tracks: MediaStreamTrack[]) {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  } as unknown as MediaStream;
}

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
      stream: { getTracks: () => [], getAudioTracks: () => [] },
    });
  }
  createAnalyser() {
    return Object.assign(new FakeAudioNode(), {
      fftSize: 256,
      getByteTimeDomainData: vi.fn((buf: Uint8Array) => buf.fill(128)),
    });
  }
}

function makePeer(callPeer: UsePeerResult['callPeer']): UsePeerResult {
  return {
    isHost: true,
    myId: 'host-peer',
    roomId: 'room',
    connected: true,
    broadcast: vi.fn(),
    sendTo: vi.fn(),
    callPeer,
    onCall: vi.fn(),
    reconnect: vi.fn(),
  };
}

function makeRoomSync(vcPeers: Set<string>): UseRoomSyncResult {
  return {
    vcActive: true,
    vcPeers,
    broadcastVcPeer: vi.fn(),
    setVcActive: vi.fn(),
  } as unknown as UseRoomSyncResult;
}

function makeCall(peerId: string) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]) => {
    listeners.get(event)?.forEach((fn) => fn(...args));
  };
  const call = {
    peer: peerId,
    answer: vi.fn(),
    close: vi.fn(() => emit('close')),
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return call;
    }),
    off: vi.fn(),
  };
  return { call: call as unknown as MediaConnection, emit };
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

describe('useVoiceChat outgoing call retry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(() => Promise.resolve(makeStream([makeTrack()]))),
      },
    });
    vi.stubGlobal('AudioContext', FakeAudioContext as unknown as typeof AudioContext);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    } else {
      delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  function mount(callPeer: UsePeerResult['callPeer'], vcPeers = new Set(['guest-1'])) {
    const peer = makePeer(callPeer);
    const props = (peers: Set<string>) => ({
      peer,
      roomSync: makeRoomSync(peers),
      isHost: true,
      myId: 'host-peer',
    });
    return renderHook((p: ReturnType<typeof props>) => useVoiceChat(p), {
      initialProps: props(vcPeers),
    });
  }

  it('retries a null outgoing call with backoff and restores the remote stream', async () => {
    const retried = makeCall('guest-1');
    const callPeer = vi
      .fn<UsePeerResult['callPeer']>()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(retried.call);

    const { result } = mount(callPeer);
    await act(async () => {
      await result.current.hostStart();
    });
    expect(callPeer).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(callPeer).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(callPeer).toHaveBeenCalledTimes(2);

    act(() => {
      retried.emit('stream', makeStream([makeTrack()]));
    });
    expect(result.current.remoteStreams['guest-1']).toBeDefined();

    act(() => {
      result.current.leave();
    });
  });

  it('redials after an outgoing connection errors before the stream arrives', async () => {
    const failed = makeCall('guest-1');
    const retried = makeCall('guest-1');
    const callPeer = vi
      .fn<UsePeerResult['callPeer']>()
      .mockReturnValueOnce(failed.call)
      .mockReturnValueOnce(retried.call);

    const { result } = mount(callPeer);
    await act(async () => {
      await result.current.hostStart();
    });
    expect(callPeer).toHaveBeenCalledTimes(1);

    act(() => {
      failed.emit('error');
    });
    expect(result.current.remoteStreams['guest-1']).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(callPeer).toHaveBeenCalledTimes(2);

    act(() => {
      retried.emit('stream', makeStream([makeTrack()]));
    });
    expect(result.current.remoteStreams['guest-1']).toBeDefined();

    act(() => {
      result.current.leave();
    });
  });

  it('drops a pending retry when the peer leaves the VC', async () => {
    const callPeer = vi.fn<UsePeerResult['callPeer']>().mockReturnValue(null);
    const { result, rerender } = mount(callPeer);
    await act(async () => {
      await result.current.hostStart();
    });
    expect(callPeer).toHaveBeenCalledTimes(1);

    await act(async () => {
      rerender({
        peer: makePeer(callPeer),
        roomSync: makeRoomSync(new Set()),
        isHost: true,
        myId: 'host-peer',
      });
      await Promise.resolve();
    });

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(callPeer).toHaveBeenCalledTimes(1);
  });

  it('drops a pending retry on leave', async () => {
    const callPeer = vi.fn<UsePeerResult['callPeer']>().mockReturnValue(null);
    const { result } = mount(callPeer);
    await act(async () => {
      await result.current.hostStart();
    });
    expect(callPeer).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.leave();
    });
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(callPeer).toHaveBeenCalledTimes(1);
  });
});
