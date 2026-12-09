/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { usePeer, CONNECT_TIMEOUT_MS } from './usePeer';
import type { UsePeerOptions } from './usePeer';
import type { SyncMessage } from '../types';
import { FILE_CHANNEL_LABEL } from '../transfer/fileTransfer';

type Handler = (...args: unknown[]) => void;

const peerMock = vi.hoisted(() => {
  class MockDataConnection {
    peer: string;
    open = false;
    label = '';
    metadata?: Record<string, unknown>;
    handlers = new Map<string, Handler[]>();
    send = vi.fn();
    close = vi.fn(() => {
      this.open = false;
      this.emit('close');
    });

    constructor(
      peer: string,
      opts?: { metadata?: Record<string, unknown>; label?: string }
    ) {
      this.peer = peer;
      this.metadata = opts?.metadata;
      this.label = opts?.label ?? '';
    }

    on(event: string, cb: Handler): this {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
      return this;
    }

    once(event: string, cb: Handler): this {
      const wrap: Handler = (...args) => {
        this.off(event, wrap);
        cb(...args);
      };
      return this.on(event, wrap);
    }

    off(event: string, cb: Handler): this {
      const list = this.handlers.get(event) ?? [];
      this.handlers.set(
        event,
        list.filter((h) => h !== cb)
      );
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const cb of [...(this.handlers.get(event) ?? [])]) cb(...args);
    }
  }

  class MockPeer {
    static instances: MockPeer[] = [];
    handlers = new Map<string, Handler[]>();
    connections: MockDataConnection[] = [];
    reconnect = vi.fn();
    destroy = vi.fn();
    constructorArgs: unknown[];

    constructor(...args: unknown[]) {
      this.constructorArgs = args;
      MockPeer.instances.push(this);
    }

    on(event: string, cb: Handler): this {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const cb of [...(this.handlers.get(event) ?? [])]) cb(...args);
    }

    connect = vi.fn(
      (
        id: string,
        opts?: { metadata?: Record<string, unknown>; label?: string }
      ) => {
        const conn = new MockDataConnection(id, opts);
        this.connections.push(conn);
        return conn;
      }
    );
  }

  return { MockPeer, MockDataConnection };
});

vi.mock('peerjs', () => ({ default: peerMock.MockPeer }));

function makeOptions(roomIdFromUrl: string | null): UsePeerOptions {
  return {
    roomIdFromUrl,
    displayName: roomIdFromUrl ? 'Guest' : 'Host',
    onMessage: vi.fn(),
    onGuestConnected: vi.fn(),
    onGuestDisconnected: vi.fn(),
    onHostDisconnected: vi.fn(),
    onConnected: vi.fn(),
  };
}

function openConn(conn: InstanceType<typeof peerMock.MockDataConnection>): void {
  conn.open = true;
  conn.emit('open');
}

function makeMsg(n: number): SyncMessage {
  return { type: 'PLAY', currentTime: n, senderId: 'sender-1' };
}

describe('usePeer · topology', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
  });

  it('reports the star topology', () => {
    const { result } = renderHook(() => usePeer(makeOptions('room-1')));

    expect(result.current.topology).toBe('star');
  });
});

describe('usePeer · explicit peer id', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
  });

  it('uses the explicit id for the Peer constructor and the host room id', () => {
    const opts = { ...makeOptions(null), peerId: 'co-viewer-abc-123' };
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    expect(peer.constructorArgs[0]).toBe('co-viewer-abc-123');
    expect(peer.constructorArgs[1]).toMatchObject({
      config: expect.objectContaining({ iceServers: expect.any(Array) }),
    });

    act(() => peer.emit('open', 'co-viewer-abc-123'));

    expect(result.current.myId).toBe('co-viewer-abc-123');
    expect(result.current.roomId).toBe('co-viewer-abc-123');
  });

  it('keeps the explicit id for a guest while joining the URL room', () => {
    const opts = { ...makeOptions('url-room'), peerId: 'co-viewer-guest-1' };
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    expect(peer.constructorArgs[0]).toBe('co-viewer-guest-1');

    act(() => peer.emit('open', 'co-viewer-guest-1'));

    expect(result.current.myId).toBe('co-viewer-guest-1');
    expect(result.current.roomId).toBe('url-room');
    expect(peer.connect).toHaveBeenCalledWith('url-room', expect.anything());
  });

  it('falls back to a server-assigned id when the explicit id is invalid', () => {
    const opts = { ...makeOptions(null), peerId: 'not a valid id!' };
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    // No explicit id argument: Peer asks the server for a random id.
    expect(typeof peer.constructorArgs[0]).toBe('object');

    act(() => peer.emit('open', 'server-assigned'));

    expect(result.current.myId).toBe('server-assigned');
    expect(result.current.roomId).toBe('server-assigned');
  });

  it('omits the explicit id argument when no peerId is supplied', () => {
    renderHook(() => usePeer(makeOptions(null)));

    const peer = peerMock.MockPeer.instances[0];
    expect(typeof peer.constructorArgs[0]).toBe('object');
  });
});

describe('usePeer · stale DataConnection identity guards', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('guest ignores close/error from conn1 after reconnecting to conn2', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    expect(peer).toBeDefined();

    act(() => peer.emit('open', 'guest-self'));
    const conn1 = peer.connections[0];
    expect(conn1).toBeDefined();
    act(() => openConn(conn1));

    expect(result.current.connected).toBe(true);

    act(() => result.current.reconnect());
    const conn2 = peer.connections[1];
    expect(conn2).toBeDefined();
    expect(conn2).not.toBe(conn1);

    act(() => openConn(conn2));
    expect(result.current.connected).toBe(true);

    // Late events from the replaced connection must not tear down conn2.
    act(() => {
      conn1.emit('close');
      conn1.emit('error');
    });

    expect(result.current.connected).toBe(true);
    expect(opts.onHostDisconnected).not.toHaveBeenCalled();
    expect(opts.onConnected).toHaveBeenCalledTimes(2);
  });

  it('guest ignores a delayed open from conn1 (no extra onConnected / flush)', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));
    const conn1 = peer.connections[0];

    // conn1 is not open yet: the message is queued for the host connection.
    act(() => result.current.broadcast(makeMsg(1)));

    act(() => result.current.reconnect());
    const conn2 = peer.connections[1];
    act(() => openConn(conn2));

    expect(conn2.send).toHaveBeenCalledTimes(1);
    expect(opts.onConnected).toHaveBeenCalledTimes(1);

    // conn1's delayed open must be ignored entirely.
    act(() => openConn(conn1));

    expect(conn2.send).toHaveBeenCalledTimes(1);
    expect(opts.onConnected).toHaveBeenCalledTimes(1);
  });

  it('host ignores close from conn1 after replacing it with conn2 for the same peer', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));
    act(() => openConn(conn1));
    expect(opts.onGuestConnected).toHaveBeenCalledTimes(1);

    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));
    expect(conn1.close).toHaveBeenCalled();
    act(() => openConn(conn2));

    act(() => conn1.emit('close'));

    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();

    const msg = makeMsg(2);
    act(() => result.current.broadcast(msg));

    expect(conn2.send).toHaveBeenCalledWith(msg);
    expect(conn1.send).not.toHaveBeenCalled();
  });

  it('host treats a current guest conn error as a departure and ignores the later close', () => {
    const opts = makeOptions(null);
    renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));
    act(() => openConn(conn1));
    expect(opts.onGuestConnected).toHaveBeenCalledTimes(1);

    act(() => conn1.emit('error', new Error('datachannel error')));

    expect(opts.onGuestDisconnected).toHaveBeenCalledTimes(1);
    expect(opts.onGuestDisconnected).toHaveBeenCalledWith('guest-1');
    expect(conn1.close).toHaveBeenCalledTimes(1);

    // The close emitted by conn1.close() (or a later one) must not notify twice.
    act(() => conn1.emit('close'));
    expect(opts.onGuestDisconnected).toHaveBeenCalledTimes(1);
  });

  it('host notifies onGuestConnected again when the same peer reconnects after an error', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));
    act(() => openConn(conn1));
    act(() => conn1.emit('error', new Error('datachannel error')));

    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));

    expect(opts.onGuestConnected).toHaveBeenCalledTimes(2);
    act(() => openConn(conn2));

    const msg = makeMsg(3);
    act(() => result.current.broadcast(msg));

    expect(conn2.send).toHaveBeenCalledWith(msg);
    expect(conn1.send).not.toHaveBeenCalled();
  });

  it('host ignores an error from a replaced guest conn', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));
    act(() => openConn(conn1));

    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));
    act(() => openConn(conn2));

    act(() => conn1.emit('error', new Error('stale error')));

    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();

    const msg = makeMsg(4);
    act(() => result.current.broadcast(msg));

    expect(conn2.send).toHaveBeenCalledWith(msg);
  });

  it('host discards the pending queue for a guest whose conn errors', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));

    // conn1 is not open yet, so the message is queued for guest-1.
    act(() => result.current.sendTo('guest-1', makeMsg(5)));
    expect(conn1.send).not.toHaveBeenCalled();

    act(() => conn1.emit('error', new Error('datachannel error')));

    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));
    act(() => openConn(conn2));

    expect(conn2.send).not.toHaveBeenCalled();
  });
});

describe('usePeer · peer error classification', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setupConnectedGuest(): {
    opts: UsePeerOptions;
    result: { current: ReturnType<typeof usePeer> };
    peer: InstanceType<typeof peerMock.MockPeer>;
  } {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));
    const conn = peer.connections[0];
    act(() => openConn(conn));

    expect(result.current.connected).toBe(true);
    expect(opts.onConnected).toHaveBeenCalledTimes(1);
    // Ignore the initial connection when asserting that no reconnect happens.
    peer.connect.mockClear();
    return { opts, result, peer };
  }

  it.each(['peer-unavailable', 'webrtc'])(
    'guest keeps the host session for a %s peer error',
    (type) => {
      const { opts, result, peer } = setupConnectedGuest();
      const message =
        type === 'peer-unavailable'
          ? 'Could not connect to peer guest-2'
          : 'MediaConnection failed';

      act(() => peer.emit('error', { type, message }));

      expect(result.current.connected).toBe(true);
      expect(opts.onHostDisconnected).not.toHaveBeenCalled();

      // Neither the backoff timer nor a new host connection may be started.
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(peer.connect).not.toHaveBeenCalled();
      expect(opts.onHostDisconnected).not.toHaveBeenCalled();
    }
  );

  it.each(['network', 'server-error'])(
    'guest treats a %s peer error as a host disconnect',
    (type) => {
      const { opts, result, peer } = setupConnectedGuest();

      act(() => peer.emit('error', { type }));

      expect(result.current.connected).toBe(false);
      expect(opts.onHostDisconnected).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(peer.connect).toHaveBeenCalledTimes(1);
      expect(opts.onHostDisconnected).toHaveBeenCalledTimes(1);
    }
  );
});

describe('usePeer · pending queue lifecycle', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('host discards the pending queue when a not-yet-open guest conn closes', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));

    const stale = makeMsg(5);
    act(() => result.current.sendTo('guest-1', stale));
    expect(conn1.send).not.toHaveBeenCalled();

    act(() => conn1.emit('close'));
    expect(opts.onGuestDisconnected).toHaveBeenCalledTimes(1);
    expect(opts.onGuestDisconnected).toHaveBeenCalledWith('guest-1');

    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));
    act(() => openConn(conn2));

    // The state queued for the closed connection is not replayed.
    expect(conn2.send).not.toHaveBeenCalled();

    const fresh = makeMsg(6);
    act(() => result.current.sendTo('guest-1', fresh));
    expect(conn2.send).toHaveBeenCalledTimes(1);
    expect(conn2.send).toHaveBeenCalledWith(fresh);
  });

  it('host keeps the new queue when open/close arrives late from a replaced guest conn', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));

    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));

    const queued = makeMsg(7);
    act(() => result.current.sendTo('guest-1', queued));

    act(() => {
      openConn(conn1);
      conn1.emit('close');
    });

    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();
    expect(opts.onGuestConnected).toHaveBeenCalledTimes(1);

    act(() => openConn(conn2));
    expect(conn2.send).toHaveBeenCalledTimes(1);
    expect(conn2.send).toHaveBeenCalledWith(queued);
    expect(conn1.send).not.toHaveBeenCalled();
  });

  it('host drops SYNC_PING queued before open but flushes other messages and sends later pings immediately', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn));

    for (let i = 0; i < 3; i += 1) {
      act(() =>
        result.current.broadcast({
          type: 'SYNC_PING',
          currentTime: i,
          isPlaying: true,
          sentAt: 1000 + i,
          senderId: 'host-1',
        })
      );
    }
    const queueUpdate: SyncMessage = {
      type: 'QUEUE_UPDATE',
      queue: [],
      currentId: null,
      currentTime: 0,
      senderId: 'host-1',
    };
    act(() => result.current.broadcast(queueUpdate));
    expect(conn.send).not.toHaveBeenCalled();

    act(() => openConn(conn));

    // Only the non-ping message survives the flush.
    expect(conn.send).toHaveBeenCalledTimes(1);
    expect(conn.send).toHaveBeenCalledWith(queueUpdate);

    const freshPing: SyncMessage = {
      type: 'SYNC_PING',
      currentTime: 9,
      isPlaying: true,
      sentAt: 2000,
      senderId: 'host-1',
    };
    act(() => result.current.broadcast(freshPing));

    expect(conn.send).toHaveBeenCalledTimes(2);
    expect(conn.send).toHaveBeenLastCalledWith(freshPing);
  });

  it('guest keeps the host queue when the host conn closes and flushes it on reconnect', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));
    const conn1 = peer.connections[0];

    const queued = makeMsg(8);
    act(() => result.current.broadcast(queued));
    expect(conn1.send).not.toHaveBeenCalled();

    act(() => conn1.emit('close'));
    expect(opts.onHostDisconnected).toHaveBeenCalledTimes(1);

    act(() => result.current.reconnect());
    const conn2 = peer.connections[1];
    act(() => openConn(conn2));

    expect(conn2.send).toHaveBeenCalledTimes(1);
    expect(conn2.send).toHaveBeenCalledWith(queued);
  });
});

describe('usePeer · host incoming connection timeout', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('notifies onGuestConnected immediately without disconnecting before the timeout', () => {
    const opts = makeOptions(null);
    renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn));

    expect(opts.onGuestConnected).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1));
    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();
  });

  it('clears the timer when the incoming conn opens in time', () => {
    const opts = makeOptions(null);
    renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn));

    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS / 2));
    act(() => openConn(conn));
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS));

    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('disconnects once after the timeout, drops the pending queue, and ignores late open/close', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn));

    act(() => result.current.sendTo('guest-1', makeMsg(1)));
    expect(conn.send).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS));

    expect(opts.onGuestDisconnected).toHaveBeenCalledTimes(1);
    expect(opts.onGuestDisconnected).toHaveBeenCalledWith('guest-1');
    expect(conn.close).toHaveBeenCalledTimes(1);

    const msg = makeMsg(2);
    // The queued message was dropped rather than being flushed on a new conn.
    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));
    act(() => openConn(conn2));
    expect(conn2.send).not.toHaveBeenCalled();

    // Messages sent afterwards must not reach the dead conn.
    act(() => result.current.broadcast(msg));
    act(() => result.current.sendTo('guest-1', msg));
    expect(conn.send).not.toHaveBeenCalled();

    // Late events from the abandoned conn must not notify again.
    act(() => {
      openConn(conn);
      conn.emit('close');
    });
    expect(opts.onGuestDisconnected).toHaveBeenCalledTimes(1);
  });

  it('does not let the replaced conn timer disconnect the new connection', () => {
    const opts = makeOptions(null);
    renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const conn1 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn1));
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS / 2));

    const conn2 = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', conn2));
    expect(conn1.close).toHaveBeenCalled();

    // Past conn1's deadline, but before conn2's own timeout: still connected.
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS / 2));
    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();

    // conn2 never opens: its timer exits the guest once.
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS / 2));
    expect(opts.onGuestDisconnected).toHaveBeenCalledTimes(1);
    expect(opts.onGuestDisconnected).toHaveBeenCalledWith('guest-1');
    expect(conn2.close).toHaveBeenCalledTimes(1);
  });
});

describe('usePeer · labelled file channel', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
  });

  it('host routes a labelled connection away from the main guest registry', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const events: unknown[] = [];
    act(() => {
      result.current.fileChannel.subscribe((event) => events.push(event));
    });

    const fileConn = new peerMock.MockDataConnection('guest-1', {
      label: FILE_CHANNEL_LABEL,
    });
    act(() => peer.emit('connection', fileConn));

    // A file connection must not become the guest's sync connection.
    expect(opts.onGuestConnected).not.toHaveBeenCalled();

    act(() => openConn(fileConn));
    act(() => fileConn.emit('data', new ArrayBuffer(8)));

    expect(events).toContainEqual({ kind: 'open', peerId: 'guest-1' });
    expect(events).toContainEqual({
      kind: 'data',
      peerId: 'guest-1',
      data: expect.any(ArrayBuffer),
    });

    // The normal connection still registers and receives broadcasts.
    const syncConn = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', syncConn));
    act(() => openConn(syncConn));
    expect(opts.onGuestConnected).toHaveBeenCalledWith('guest-1', 'Alice');

    const msg = makeMsg(1);
    act(() => result.current.broadcast(msg));
    expect(syncConn.send).toHaveBeenCalledWith(msg);
    expect(fileConn.send).not.toHaveBeenCalled();

    // Sending binary explicitly targets the file connection.
    act(() => {
      expect(result.current.fileChannel.send('guest-1', msg)).toBe(true);
    });
    expect(fileConn.send).toHaveBeenCalledWith(msg);
    expect(syncConn.send).toHaveBeenCalledTimes(1);
  });

  it('guest accepts a labelled connection without replacing the host sync conn', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));
    const syncConn = peer.connections[0];

    const events: unknown[] = [];
    act(() => {
      result.current.fileChannel.subscribe((event) => events.push(event));
    });

    const fileConn = new peerMock.MockDataConnection('host-1', {
      label: FILE_CHANNEL_LABEL,
    });
    act(() => peer.emit('connection', fileConn));
    act(() => openConn(fileConn));

    expect(result.current.connected).toBe(false);
    expect(events).toContainEqual({ kind: 'open', peerId: 'host-1' });

    // The sync connection is untouched: later broadcasts still use it.
    act(() => openConn(syncConn));
    expect(result.current.connected).toBe(true);
    const msg = makeMsg(2);
    act(() => result.current.broadcast(msg));
    expect(syncConn.send).toHaveBeenCalledWith(msg);
    expect(fileConn.send).not.toHaveBeenCalledWith(msg);
  });
});

describe('usePeer · file channel connect timeout', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('abandons a file connection that never opens and notifies close once', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));

    const events: unknown[] = [];
    act(() => {
      result.current.fileChannel.subscribe((event) => events.push(event));
    });

    act(() => result.current.fileChannel.open('guest-1'));
    const fileConn = peer.connections[1];
    expect(result.current.fileChannel.isOpen('guest-1')).toBe(false);

    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1));
    expect(fileConn.close).not.toHaveBeenCalled();
    expect(result.current.fileChannel.isOpen('guest-1')).toBe(false);

    act(() => vi.advanceTimersByTime(1));
    expect(fileConn.close).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => (e as { kind: string }).kind === 'close')).toEqual([
      { kind: 'close', peerId: 'guest-1' },
    ]);
  });

  it('creates a fresh connection when open() is retried after the timeout', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));

    act(() => result.current.fileChannel.open('guest-1'));
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS));
    const callsBeforeRetry = peer.connect.mock.calls.length;

    act(() => result.current.fileChannel.open('guest-1'));

    expect(peer.connect.mock.calls.length).toBe(callsBeforeRetry + 1);
    expect(peer.connect).toHaveBeenLastCalledWith('guest-1', {
      label: FILE_CHANNEL_LABEL,
      reliable: true,
    });
    expect(peer.connections).toHaveLength(3);
  });

  it('keeps a file connection that opened before the deadline', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));

    act(() => result.current.fileChannel.open('guest-1'));
    const fileConn = peer.connections[1];

    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS / 2));
    act(() => openConn(fileConn));
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS));

    expect(fileConn.close).not.toHaveBeenCalled();
    expect(result.current.fileChannel.isOpen('guest-1')).toBe(true);
    expect(result.current.fileChannel.send('guest-1', makeMsg(1))).toBe(true);
  });

  it('ignores a late close/error from an abandoned file connection', () => {
    const opts = makeOptions('room-1');
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'guest-self'));

    const events: unknown[] = [];
    act(() => {
      result.current.fileChannel.subscribe((event) => events.push(event));
    });

    act(() => result.current.fileChannel.open('guest-1'));
    const fileConn = peer.connections[1];
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS));

    act(() => {
      fileConn.emit('close');
      fileConn.emit('error', new Error('late'));
    });

    expect(events.filter((e) => (e as { kind: string }).kind === 'close')).toHaveLength(1);
  });

  it('does not change host guest state when an unopened file connection times out', () => {
    const opts = makeOptions(null);
    const { result } = renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const syncConn = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', syncConn));
    act(() => openConn(syncConn));

    const events: unknown[] = [];
    act(() => {
      result.current.fileChannel.subscribe((event) => events.push(event));
    });

    const fileConn = new peerMock.MockDataConnection('guest-1', {
      label: FILE_CHANNEL_LABEL,
    });
    act(() => peer.emit('connection', fileConn));
    act(() => vi.advanceTimersByTime(CONNECT_TIMEOUT_MS));

    expect(fileConn.close).toHaveBeenCalledTimes(1);
    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();
    expect(opts.onGuestConnected).toHaveBeenCalledTimes(1);

    const msg = makeMsg(9);
    act(() => result.current.broadcast(msg));
    expect(syncConn.send).toHaveBeenCalledWith(msg);
    expect(events).toContainEqual({ kind: 'close', peerId: 'guest-1' });
  });
});

describe('usePeer · guest metadata name', () => {
  beforeEach(() => {
    peerMock.MockPeer.instances.length = 0;
    vi.clearAllMocks();
  });

  it('passes an empty name when metadata.name is not a usable string', () => {
    const opts = makeOptions(null);
    renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const cases: Array<[string, unknown]> = [
      ['guest-1', 123],
      ['guest-2', {}],
      ['guest-3', '   '],
    ];
    for (const [peerId, name] of cases) {
      const conn = new peerMock.MockDataConnection(peerId, { metadata: { name } });
      act(() => peer.emit('connection', conn));
    }

    expect(opts.onGuestConnected).toHaveBeenNthCalledWith(1, 'guest-1', '');
    expect(opts.onGuestConnected).toHaveBeenNthCalledWith(2, 'guest-2', '');
    expect(opts.onGuestConnected).toHaveBeenNthCalledWith(3, 'guest-3', '');
    expect(opts.onGuestDisconnected).not.toHaveBeenCalled();
  });

  it('trims and truncates long names while keeping normal names intact', () => {
    const opts = makeOptions(null);
    renderHook(() => usePeer(opts));

    const peer = peerMock.MockPeer.instances[0];
    act(() => peer.emit('open', 'host-1'));

    const long = new peerMock.MockDataConnection('guest-1', {
      metadata: { name: `  ${'a'.repeat(30)}  ` },
    });
    act(() => peer.emit('connection', long));
    expect(opts.onGuestConnected).toHaveBeenCalledWith('guest-1', 'a'.repeat(24));

    const normal = new peerMock.MockDataConnection('guest-2', {
      metadata: { name: 'Alice' },
    });
    act(() => peer.emit('connection', normal));
    expect(opts.onGuestConnected).toHaveBeenCalledWith('guest-2', 'Alice');
  });
});
