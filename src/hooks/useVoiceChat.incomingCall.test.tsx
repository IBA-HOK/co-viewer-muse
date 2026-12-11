import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { MediaConnection } from 'peerjs';
import { useVoiceChat, type UseVoiceChatResult } from './useVoiceChat';
import type { UsePeerResult } from './usePeer';
import type { UseRoomSyncResult } from './useRoomSync';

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

const createdNodes = {
  sources: [] as FakeAudioNode[],
  analysers: [] as FakeAudioNode[],
  gains: [] as FakeAudioNode[],
  contexts: [] as FakeAudioContext[],
};

function resetCreatedNodes() {
  createdNodes.sources = [];
  createdNodes.analysers = [];
  createdNodes.gains = [];
  createdNodes.contexts = [];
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

function makePeer(opts: {
  isHost: boolean;
  myId: string;
  roomId: string;
}): UsePeerResult {
  return {
    isHost: opts.isHost,
    myId: opts.myId,
    roomId: opts.roomId,
    connected: true,
    broadcast: vi.fn(),
    sendTo: vi.fn(),
    callPeer: vi.fn(() => null),
    onCall: vi.fn(),
    reconnect: vi.fn(),
  } as unknown as UsePeerResult;
}

function makeRoomSync(vcPeers: Set<string>): UseRoomSyncResult {
  return {
    vcActive: true,
    vcPeers,
    broadcastVcPeer: vi.fn(),
    setVcActive: vi.fn(),
  } as unknown as UseRoomSyncResult;
}

function makeCall(peerId: string, opts: { emitClose?: boolean } = {}) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]) => {
    listeners.get(event)?.forEach((fn) => fn(...args));
  };
  const call = {
    peer: peerId,
    answer: vi.fn(),
    close: vi.fn(() => {
      if (opts.emitClose !== false) emit('close');
    }),
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return call;
    }),
    off: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(fn);
      return call;
    }),
  };
  return {
    call: call as unknown as MediaConnection,
    emit,
    answer: call.answer,
    close: call.close,
  };
}

let cleanupFns: Array<() => void> = [];

function mountVoice(opts: {
  isHost: boolean;
  myId: string;
  roomId: string;
  vcPeers: Set<string>;
}) {
  const peer = makePeer(opts);
  let handler: ((call: MediaConnection) => void) | null = null;
  peer.onCall = vi.fn((cb: (call: MediaConnection) => void) => {
    handler = cb;
  });

  const props = (vcPeers: Set<string>) => ({
    peer,
    roomSync: makeRoomSync(vcPeers),
    isHost: opts.isHost,
    myId: opts.myId,
  });

  const { result, rerender, unmount } = renderHook(
    (p: ReturnType<typeof props>) => useVoiceChat(p),
    { initialProps: props(opts.vcPeers) }
  );
  cleanupFns.push(unmount);

  return {
    result,
    peer,
    rerender: (vcPeers: Set<string>) => rerender(props(vcPeers)),
    receive: (call: MediaConnection) => {
      if (!handler) throw new Error('onCall handler not registered');
      handler(call);
    },
  };
}

async function startVc(
  result: { current: UseVoiceChatResult },
  isHost: boolean
) {
  if (isHost) {
    await act(async () => {
      await result.current.hostStart();
    });
  } else {
    await act(async () => {
      result.current.guestJoin();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
  }
  expect(result.current.inVc).toBe(true);
}

describe('useVoiceChat incoming media call validation', () => {
  beforeEach(() => {
    resetCreatedNodes();
    localStorage.clear();
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(() => Promise.resolve(makeStream([makeTrack()]))) },
    });
    vi.stubGlobal(
      'AudioContext',
      FakeAudioContext as unknown as typeof AudioContext
    );
  });

  afterEach(() => {
    cleanupFns.forEach((unmount) => unmount());
    cleanupFns = [];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    } else {
      delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it('keeps an unverified caller pending, then closes it when the grace expires', async () => {
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(),
    });
    await startVc(result, true);

    const attacker = makeCall('attacker-1');
    act(() => {
      receive(attacker.call);
    });

    expect(attacker.answer).not.toHaveBeenCalled();
    act(() => {
      attacker.emit('stream', makeStream([makeTrack()]));
    });
    expect(result.current.remoteStreams['attacker-1']).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(attacker.close).not.toHaveBeenCalled();
    expect(attacker.answer).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(attacker.close).toHaveBeenCalledTimes(1);
    expect(attacker.answer).not.toHaveBeenCalled();
  });

  it('answers a caller already listed in vcPeers', async () => {
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['guest-1']),
    });
    await startVc(result, true);

    const guest = makeCall('guest-1');
    act(() => {
      receive(guest.call);
    });

    expect(guest.answer).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(guest.close).not.toHaveBeenCalled();
  });

  it('promotes a pending caller when vcPeers starts including it', async () => {
    const { result, receive, rerender } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(),
    });
    await startVc(result, true);

    const guest = makeCall('guest-1');
    act(() => {
      receive(guest.call);
    });
    expect(guest.answer).not.toHaveBeenCalled();

    await act(async () => {
      rerender(new Set(['guest-1']));
      await Promise.resolve();
    });

    expect(guest.answer).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(guest.close).not.toHaveBeenCalled();
  });

  it('closes a host call without registering it before JOIN', () => {
    const { result, receive } = mountVoice({
      isHost: false,
      myId: 'guest-peer',
      roomId: 'host-1',
      vcPeers: new Set(['host-1']),
    });
    expect(result.current.inVc).toBe(false);
    const remoteStreamsBefore = result.current.remoteStreams;

    const host = makeCall('host-1');
    act(() => {
      receive(host.call);
    });

    expect(host.answer).not.toHaveBeenCalled();
    expect(host.close).toHaveBeenCalledTimes(1);
    expect(result.current.remoteStreams).toBe(remoteStreamsBefore);
    expect(result.current.remoteStreams['host-1']).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(host.answer).not.toHaveBeenCalled();
  });

  it('closes a host call after leaving even though vcPeers still lists the host', async () => {
    const { result, receive } = mountVoice({
      isHost: false,
      myId: 'guest-peer',
      roomId: 'host-1',
      vcPeers: new Set(['host-1']),
    });
    await startVc(result, false);

    act(() => {
      result.current.leave();
    });
    expect(result.current.inVc).toBe(false);
    const remoteStreamsBefore = result.current.remoteStreams;

    const host = makeCall('host-1');
    act(() => {
      receive(host.call);
    });

    expect(host.answer).not.toHaveBeenCalled();
    expect(host.close).toHaveBeenCalledTimes(1);
    expect(result.current.remoteStreams).toBe(remoteStreamsBefore);
    expect(result.current.remoteStreams['host-1']).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(host.answer).not.toHaveBeenCalled();
  });

  it('accepts the host call immediately on a guest even before VC_PEER arrives', async () => {
    const { result, receive } = mountVoice({
      isHost: false,
      myId: 'guest-peer',
      roomId: 'host-1',
      vcPeers: new Set(),
    });
    await startVc(result, false);

    const host = makeCall('host-1');
    act(() => {
      receive(host.call);
    });

    expect(host.answer).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(host.close).not.toHaveBeenCalled();
  });

  it('uses volumes set before the remote stream attaches instead of saved values', async () => {
    localStorage.setItem(
      'co-viewer:mixer',
      JSON.stringify({ vcMaster: 100, vcPeers: { 'peer-a': 100 } })
    );
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['peer-a']),
    });

    act(() => {
      result.current.setMasterVolume(30);
      result.current.setPeerVolume('peer-a', 40);
    });
    await startVc(result, true);

    const guest = makeCall('peer-a');
    act(() => {
      receive(guest.call);
    });
    act(() => {
      guest.emit('stream', makeStream([makeTrack()]));
    });

    expect(createdNodes.gains[0].gain.value).toBeCloseTo(0.3);
    expect(createdNodes.gains[1].gain.value).toBeCloseTo(0.4);
    expect(result.current.getMasterVolume()).toBe(30);
    expect(result.current.getPeerVolume('peer-a')).toBe(40);
  });

  it('starts remote gains at the saved values when nothing was set', async () => {
    localStorage.setItem(
      'co-viewer:mixer',
      JSON.stringify({ vcMaster: 60, vcPeers: { 'peer-a': 30 } })
    );
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['peer-a']),
    });
    await startVc(result, true);

    const guest = makeCall('peer-a');
    act(() => {
      receive(guest.call);
    });
    act(() => {
      guest.emit('stream', makeStream([makeTrack()]));
    });

    expect(createdNodes.gains[0].gain.value).toBeCloseTo(0.6);
    expect(createdNodes.gains[1].gain.value).toBeCloseTo(0.3);
    expect(result.current.getMasterVolume()).toBe(60);
    expect(result.current.getPeerVolume('peer-a')).toBe(30);
  });

  it('uses volumes set before attaching when localStorage.getItem throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('localStorage unavailable');
    });
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['peer-a']),
    });

    act(() => {
      result.current.setMasterVolume(30);
      result.current.setPeerVolume('peer-a', 40);
    });
    await startVc(result, true);

    const guest = makeCall('peer-a');
    act(() => {
      receive(guest.call);
    });
    act(() => {
      guest.emit('stream', makeStream([makeTrack()]));
    });

    expect(createdNodes.gains[0].gain.value).toBeCloseTo(0.3);
    expect(createdNodes.gains[1].gain.value).toBeCloseTo(0.4);
    expect(result.current.getMasterVolume()).toBe(30);
    expect(result.current.getPeerVolume('peer-a')).toBe(40);
  });

  it('disconnects every remote analyser node on leave even when close arrives later', async () => {
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['guest-1']),
    });
    await startVc(result, true);

    // Leave closes the connection but its async 'close' event never reaches
    // handleConnectionEnded in this scenario.
    const guest = makeCall('guest-1', { emitClose: false });
    act(() => {
      receive(guest.call);
    });
    act(() => {
      guest.emit('stream', makeStream([makeTrack()]));
    });
    expect(result.current.remoteStreams['guest-1']).toBeDefined();
    expect(createdNodes.sources).toHaveLength(2);
    expect(createdNodes.analysers).toHaveLength(2);
    expect(createdNodes.gains).toHaveLength(2);

    act(() => {
      result.current.leave();
    });

    expect(result.current.inVc).toBe(false);
    expect(result.current.audioLevels).toEqual({});
    createdNodes.sources.forEach((node) => expect(node.disconnect).toHaveBeenCalled());
    createdNodes.analysers.forEach((node) => expect(node.disconnect).toHaveBeenCalled());
    createdNodes.gains.forEach((node) => expect(node.disconnect).toHaveBeenCalled());
    expect(createdNodes.contexts[0].close).toHaveBeenCalled();
  });

  it('does not publish levels for a peer from the previous VC session', async () => {
    const { result, receive, rerender } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['guest-1']),
    });
    await startVc(result, true);

    const oldGuest = makeCall('guest-1');
    act(() => {
      receive(oldGuest.call);
    });
    act(() => {
      oldGuest.emit('stream', makeStream([makeTrack()]));
    });

    act(() => {
      result.current.leave();
    });
    expect(result.current.audioLevels['guest-1']).toBeUndefined();

    await act(async () => {
      rerender(new Set(['guest-2']));
      await Promise.resolve();
    });
    await startVc(result, true);

    const newGuest = makeCall('guest-2');
    act(() => {
      receive(newGuest.call);
    });
    act(() => {
      newGuest.emit('stream', makeStream([makeTrack()]));
    });
    act(() => {
      vi.advanceTimersByTime(100);
    });

    expect(result.current.audioLevels['guest-2']).toBe(0);
    expect(result.current.audioLevels['guest-1']).toBeUndefined();
  });

  it('answers a re-sent call from the same peer and closes the previous one', async () => {
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['guest-1']),
    });
    await startVc(result, true);

    const call1 = makeCall('guest-1');
    act(() => {
      receive(call1.call);
    });
    const stream1 = makeStream([makeTrack()]);
    act(() => {
      call1.emit('stream', stream1);
    });
    expect(result.current.remoteStreams['guest-1']).toBe(stream1);
    const oldRemoteSource = createdNodes.sources[1];

    const call2 = makeCall('guest-1');
    act(() => {
      receive(call2.call);
    });

    // The second call is answered and the first call is hung up.
    expect(call2.answer).toHaveBeenCalledTimes(1);
    expect(call1.answer).toHaveBeenCalledTimes(1);
    expect(call1.close).toHaveBeenCalledTimes(1);
    expect(oldRemoteSource.disconnect).toHaveBeenCalled();
    expect(result.current.remoteStreams['guest-1']).toBeUndefined();

    const stream2 = makeStream([makeTrack()]);
    act(() => {
      call2.emit('stream', stream2);
    });
    expect(result.current.remoteStreams['guest-1']).toBe(stream2);
    const newRemoteSource = createdNodes.sources[createdNodes.sources.length - 1];

    // A late close from the old call must not tear down the new connection.
    act(() => {
      call1.emit('close');
    });
    expect(result.current.remoteStreams['guest-1']).toBe(stream2);
    expect(newRemoteSource.disconnect).not.toHaveBeenCalled();

    act(() => {
      result.current.leave();
    });
    expect(call2.close).toHaveBeenCalledTimes(1);
    expect(call1.close).toHaveBeenCalledTimes(1);
    expect(newRemoteSource.disconnect).toHaveBeenCalled();
  });

  it('still releases remote analyser nodes when a peer closes its call', async () => {
    const { result, receive } = mountVoice({
      isHost: true,
      myId: 'host-peer',
      roomId: 'host-peer',
      vcPeers: new Set(['guest-1']),
    });
    await startVc(result, true);

    const guest = makeCall('guest-1');
    act(() => {
      receive(guest.call);
    });
    act(() => {
      guest.emit('stream', makeStream([makeTrack()]));
    });
    const remoteSource = createdNodes.sources[1];
    const remoteAnalyser = createdNodes.analysers[1];
    const remoteGain = createdNodes.gains[1];

    act(() => {
      guest.emit('close');
    });

    expect(result.current.remoteStreams['guest-1']).toBeUndefined();
    expect(remoteSource.disconnect).toHaveBeenCalled();
    expect(remoteAnalyser.disconnect).toHaveBeenCalled();
    expect(remoteGain.disconnect).toHaveBeenCalled();
  });
});
