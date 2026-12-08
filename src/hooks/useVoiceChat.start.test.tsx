import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { MediaConnection } from 'peerjs';
import { useVoiceChat } from './useVoiceChat';
import type { UsePeerResult } from './usePeer';
import type { UseRoomSyncResult } from './useRoomSync';

// jsdom has no AudioWorkletNode; the noise-suppressor module subclasses it at import time.
vi.mock('@sapphi-red/web-noise-suppressor', () => ({
  RnnoiseWorkletNode: class {},
  loadRnnoise: vi.fn(),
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makePeer(): UsePeerResult {
  return {
    isHost: true,
    myId: 'host-peer',
    roomId: 'room',
    connected: true,
    broadcast: vi.fn(),
    sendTo: vi.fn(),
    callPeer: vi.fn(() => null),
    onCall: vi.fn(),
    reconnect: vi.fn(),
  };
}

function makeRoomSync(broadcastVcPeer = vi.fn(), setVcActive = vi.fn()): UseRoomSyncResult {
  return {
    vcActive: false,
    vcPeers: new Set<string>(),
    broadcastVcPeer,
    setVcActive,
  } as unknown as UseRoomSyncResult;
}

class FakeAudioNode {
  connect = vi.fn();
  disconnect = vi.fn();
}

let createdNodes: {
  sources: FakeAudioNode[];
  analysers: FakeAudioNode[];
  gains: FakeAudioNode[];
  contexts: FakeAudioContext[];
};

function resetCreatedNodes() {
  createdNodes = { sources: [], analysers: [], gains: [], contexts: [] };
}

class FakeAudioContext {
  state = 'running';
  destination = {};
  resume = vi.fn(() => Promise.resolve());
  close = vi.fn(() => Promise.resolve());
  constructor() {
    createdNodes.contexts.push(this);
  }
  createGain() {
    const node = Object.assign(new FakeAudioNode(), { gain: { value: 1 } });
    createdNodes.gains.push(node);
    return node;
  }
  createMediaStreamSource() {
    const node = new FakeAudioNode();
    createdNodes.sources.push(node);
    return node;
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
    const node = Object.assign(new FakeAudioNode(), {
      fftSize: 256,
      getByteTimeDomainData: vi.fn((buf: Uint8Array) => buf.fill(128)),
    });
    createdNodes.analysers.push(node);
    return node;
  }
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

describe('useVoiceChat start cancellation', () => {
  const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

  beforeEach(() => {
    vi.useFakeTimers();
    resetCreatedNodes();
    localStorage.clear();
    vi.stubGlobal('AudioContext', FakeAudioContext as unknown as typeof AudioContext);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    } else {
      delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  function stubGetUserMedia(getUserMedia: () => Promise<MediaStream>) {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
  }

  it('aborts a pending start when hostStop is called before the mic is granted', async () => {
    const d = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => d.promise);
    stubGetUserMedia(getUserMedia);
    const track = makeTrack();
    const stream = makeStream([track]);
    const broadcastVcPeer = vi.fn();
    const setVcActive = vi.fn();

    const { result } = renderHook(() =>
      useVoiceChat({
        peer: makePeer(),
        roomSync: makeRoomSync(broadcastVcPeer, setVcActive),
        isHost: true,
        myId: 'host-peer',
      })
    );

    act(() => {
      result.current.hostStart();
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(result.current.starting).toBe(true);

    act(() => {
      result.current.hostStop();
    });

    await act(async () => {
      d.resolve(stream);
      await d.promise;
      await Promise.resolve();
    });

    expect(result.current.inVc).toBe(false);
    expect(broadcastVcPeer).not.toHaveBeenCalledWith(true);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(result.current.starting).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('aborts a pending start when the component unmounts before the mic is granted', async () => {
    const d = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => d.promise);
    stubGetUserMedia(getUserMedia);
    const track = makeTrack();
    const stream = makeStream([track]);
    const broadcastVcPeer = vi.fn();

    const { result, unmount } = renderHook(() =>
      useVoiceChat({
        peer: makePeer(),
        roomSync: makeRoomSync(broadcastVcPeer),
        isHost: true,
        myId: 'host-peer',
      })
    );

    act(() => {
      result.current.hostStart();
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(result.current.starting).toBe(true);

    act(() => {
      unmount();
    });

    await act(async () => {
      d.resolve(stream);
      await d.promise;
      await Promise.resolve();
    });

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(createdNodes.contexts).toHaveLength(0);
    expect(broadcastVcPeer).not.toHaveBeenCalledWith(true);
  });

  it('shares one getUserMedia call when hostStart is invoked twice', async () => {
    const d = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => d.promise);
    stubGetUserMedia(getUserMedia);

    const { result } = renderHook(() =>
      useVoiceChat({
        peer: makePeer(),
        roomSync: makeRoomSync(),
        isHost: true,
        myId: 'host-peer',
      })
    );

    act(() => {
      result.current.hostStart();
      result.current.hostStart();
    });

    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // Cancel and settle so the pending start does not outlive the test.
    act(() => {
      result.current.hostStop();
    });
    await act(async () => {
      d.resolve(makeStream([makeTrack()]));
      await d.promise;
      await Promise.resolve();
    });
  });

  it('uses the master volume set before VC start instead of the saved mixer value', async () => {
    localStorage.setItem(
      'co-viewer:mixer',
      JSON.stringify({ vcMaster: 100, vcPeers: { 'peer-a': 100 } })
    );
    stubGetUserMedia(() => Promise.resolve(makeStream([makeTrack()])));

    const roomSync = makeRoomSync();
    roomSync.vcActive = true;
    const { result } = renderHook(() =>
      useVoiceChat({
        peer: makePeer(),
        roomSync,
        isHost: true,
        myId: 'host-peer',
      })
    );

    act(() => {
      result.current.setMasterVolume(30);
    });
    await act(async () => {
      await result.current.hostStart();
    });

    expect(result.current.inVc).toBe(true);
    expect(createdNodes.gains[0].gain.value).toBeCloseTo(0.3);
    expect(result.current.getMasterVolume()).toBe(30);
  });

  it('still starts the master gain at the saved value when nothing was set', async () => {
    localStorage.setItem('co-viewer:mixer', JSON.stringify({ vcMaster: 60 }));
    stubGetUserMedia(() => Promise.resolve(makeStream([makeTrack()])));

    const roomSync = makeRoomSync();
    roomSync.vcActive = true;
    const { result } = renderHook(() =>
      useVoiceChat({
        peer: makePeer(),
        roomSync,
        isHost: true,
        myId: 'host-peer',
      })
    );

    await act(async () => {
      await result.current.hostStart();
    });

    expect(createdNodes.gains[0].gain.value).toBeCloseTo(0.6);
    expect(result.current.getMasterVolume()).toBe(60);
  });

  it('uses the volume set before VC start when localStorage.getItem throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('localStorage unavailable');
    });
    stubGetUserMedia(() => Promise.resolve(makeStream([makeTrack()])));

    const roomSync = makeRoomSync();
    roomSync.vcActive = true;
    const { result } = renderHook(() =>
      useVoiceChat({
        peer: makePeer(),
        roomSync,
        isHost: true,
        myId: 'host-peer',
      })
    );

    act(() => {
      result.current.setMasterVolume(30);
    });
    await act(async () => {
      await result.current.hostStart();
    });

    expect(createdNodes.gains[0].gain.value).toBeCloseTo(0.3);
    expect(result.current.getMasterVolume()).toBe(30);
  });

  it('disconnects remote analyser nodes and closes the AudioContext on unmount', async () => {
    stubGetUserMedia(() => Promise.resolve(makeStream([makeTrack()])));
    const peer = makePeer();
    let handler: ((call: MediaConnection) => void) | null = null;
    peer.onCall = vi.fn((cb: (call: MediaConnection) => void) => {
      handler = cb;
    });
    const roomSync = makeRoomSync();
    roomSync.vcActive = true;
    roomSync.vcPeers = new Set(['guest-1']);

    const { result, unmount } = renderHook(() =>
      useVoiceChat({ peer, roomSync, isHost: true, myId: 'host-peer' })
    );
    await act(async () => {
      await result.current.hostStart();
    });
    expect(result.current.inVc).toBe(true);

    const guest = makeCall('guest-1');
    act(() => {
      handler!(guest.call);
    });
    act(() => {
      guest.emit('stream', makeStream([makeTrack()]));
    });
    expect(createdNodes.sources).toHaveLength(2);
    const remoteSource = createdNodes.sources[1];
    const remoteAnalyser = createdNodes.analysers[1];
    const remoteGain = createdNodes.gains[1];
    const ctx = createdNodes.contexts[0];

    act(() => {
      unmount();
    });

    expect(remoteSource.disconnect).toHaveBeenCalled();
    expect(remoteAnalyser.disconnect).toHaveBeenCalled();
    expect(remoteGain.disconnect).toHaveBeenCalled();
    expect(ctx.close).toHaveBeenCalled();
  });
});
