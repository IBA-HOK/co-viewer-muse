/**
 * @vitest-environment jsdom
 *
 * End-to-end check of user seek propagation over a simulated PeerJS star:
 * native player surface -> platform hook -> useRoomSync.reportLocalEvent ->
 * transport (guest -> host -> other guests) -> guest controller.seekTo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { useRoomSync, type UseRoomSyncResult } from './useRoomSync';
import { useYouTubePlayer, type UseYouTubePlayerResult } from './useYouTubePlayer';
import { useNiconicoPlayer, type UseNiconicoPlayerResult } from './useNiconicoPlayer';
import type {
  LocalPlayerEvent,
  Participant,
  Role,
  SyncMessage,
} from '../types';

const YT_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

interface YTEvents {
  onReady?: (e: { target: unknown; data: number }) => void;
  onStateChange?: (e: { target: unknown; data: number }) => void;
  onError?: (e: { data: number }) => void;
}

class FakeYTPlayer {
  currentTime = 0;
  seekTo = vi.fn((seconds: number) => {
    this.currentTime = seconds;
  });
  loadVideoById = vi.fn((_id: string, start?: number) => {
    this.currentTime = typeof start === 'number' ? start : 0;
  });
  cueVideoById = vi.fn();
  playVideo = vi.fn();
  pauseVideo = vi.fn();
  setVolume = vi.fn();
  getVolume = vi.fn(() => 100);
  destroy = vi.fn();
  private readonly events: YTEvents;

  constructor(_el: HTMLElement, options: { events?: YTEvents }) {
    this.events = options.events ?? {};
  }

  getCurrentTime() {
    return this.currentTime;
  }

  emitReady() {
    this.events.onReady?.({ target: this, data: 0 });
  }

  emitState(state: number) {
    this.events.onStateChange?.({ target: this, data: state });
  }
}

const allYtPlayers: FakeYTPlayer[] = [];

function installYouTubeStub() {
  allYtPlayers.length = 0;
  (window as unknown as { YT?: unknown }).YT = {
    Player: function PlayerMock(el: HTMLElement, options: { events?: YTEvents }) {
      const p = new FakeYTPlayer(el, options);
      allYtPlayers.push(p);
      return p;
    },
    PlayerState: YT_STATE,
  };
}

/** Models usePeer's star routing (not a generic bus). */
class StarNetwork {
  readonly hostId = 'host-1';
  private readonly handlers = new Map<
    string,
    (msg: SyncMessage, fromPeerId: string) => void
  >();
  readonly sent: SyncMessage[] = [];

  register(id: string, handler: (msg: SyncMessage, fromPeerId: string) => void) {
    this.handlers.set(id, handler);
  }

  private deliver(to: string, from: string, msg: SyncMessage) {
    this.handlers.get(to)?.(msg, from);
  }

  broadcast = (from: string) => (msg: SyncMessage) => {
    this.sent.push(msg);
    if (from === this.hostId) {
      for (const id of this.handlers.keys()) {
        if (id !== from) this.deliver(id, from, msg);
      }
    } else {
      // Guest broadcast in usePeer sends only over hostConnRef.
      this.deliver(this.hostId, from, msg);
    }
  };

  sendTo = (from: string) => (peerId: string, msg: SyncMessage) => {
    this.sent.push(msg);
    if (from === this.hostId) {
      this.deliver(peerId, from, msg);
    } else {
      // Guest sendTo in usePeer writes to hostConnRef.
      this.deliver(this.hostId, from, msg);
    }
  };
}

interface NodeHandles {
  roomSync: UseRoomSyncResult;
  yt?: UseYouTubePlayerResult | null;
  nico?: UseNiconicoPlayerResult | null;
}

function YouTubeAdapter(props: {
  nodeId: string;
  roomSync: UseRoomSyncResult;
  handles: Record<string, NodeHandles>;
}) {
  const yt = useYouTubePlayer({
    isRemoteSyncingRef: props.roomSync.isRemoteSyncingRef,
    onLocalEvent: props.roomSync.reportLocalEvent,
  });

  useEffect(() => {
    props.roomSync.controllerRef.current = yt;
    props.handles[props.nodeId].yt = yt;
  }, [yt, props.roomSync, props.handles, props.nodeId]);

  useEffect(() => {
    if (yt.ready) props.roomSync.onControllerReady();
  }, [yt.ready, props.roomSync]);

  return <div ref={yt.containerRef} />;
}

function NiconicoAdapter(props: {
  nodeId: string;
  roomSync: UseRoomSyncResult;
  handles: Record<string, NodeHandles>;
}) {
  const nico = useNiconicoPlayer({
    isRemoteSyncingRef: props.roomSync.isRemoteSyncingRef,
    onLocalEvent: props.roomSync.reportLocalEvent,
  });

  useEffect(() => {
    props.roomSync.controllerRef.current = nico;
    props.handles[props.nodeId].nico = nico;
  }, [nico, props.roomSync, props.handles, props.nodeId]);

  useEffect(() => {
    if (nico.ready) props.roomSync.onControllerReady();
  }, [nico.ready, props.roomSync]);

  return <div ref={nico.containerRef} />;
}

function PeerNode(props: {
  id: string;
  isHost: boolean;
  platform: 'youtube' | 'niconico';
  network: StarNetwork;
  handles: Record<string, NodeHandles>;
}) {
  const roomSync = useRoomSync({
    isHost: props.isHost,
    myId: props.id,
    connected: true,
    myName: props.id,
    broadcast: props.network.broadcast(props.id),
    sendTo: props.network.sendTo(props.id),
    hostPeerId: props.network.hostId,
  });

  props.handles[props.id] = { ...props.handles[props.id], roomSync };
  props.network.register(props.id, roomSync.handleIncoming);

  return (
    <div data-testid={`node-${props.id}`}>
      {props.platform === 'youtube' ? (
        <YouTubeAdapter
          nodeId={props.id}
          roomSync={roomSync}
          handles={props.handles}
        />
      ) : (
        <NiconicoAdapter
          nodeId={props.id}
          roomSync={roomSync}
          handles={props.handles}
        />
      )}
    </div>
  );
}

const ROLES: Participant[] = [
  { peerId: 'host-1', name: 'Host (Host)', isHost: true, role: 'Host' },
  { peerId: 'ctrl-1', name: 'Controller', isHost: false, role: 'Controller' },
  { peerId: 'viewer-1', name: 'Viewer', isHost: false, role: 'Viewer' },
];

async function mountRoom(platform: 'youtube' | 'niconico') {
  const network = new StarNetwork();
  const handles: Record<string, NodeHandles> = {};

  render(
    <>
      <PeerNode id="host-1" isHost platform={platform} network={network} handles={handles} />
      <PeerNode id="ctrl-1" isHost={false} platform={platform} network={network} handles={handles} />
      <PeerNode id="viewer-1" isHost={false} platform={platform} network={network} handles={handles} />
    </>
  );

  if (platform === 'youtube') {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(allYtPlayers).toHaveLength(3);
    for (const p of allYtPlayers) {
      act(() => p.emitReady());
    }
  }

  const sendRoster = () => {
    for (const [peerId, h] of Object.entries(handles)) {
      if (peerId === 'host-1') continue;
      act(() => {
        h.roomSync.handleIncoming(
          { type: 'PARTICIPANTS', participants: ROLES, senderId: 'host-1' },
          'host-1'
        );
      });
    }
    act(() => {
      // Host commits its own roster from the same authoritative list.
      handles['host-1'].roomSync.handleIncoming(
        { type: 'PARTICIPANTS', participants: ROLES, senderId: 'host-1' },
        'host-1'
      );
    });
  };
  sendRoster();

  const videoId =
    platform === 'youtube' ? 'abc123def45' : 'sm123456';
  act(() => {
    handles['host-1'].roomSync.localLoadMedia(platform, videoId);
  });
  act(() => {
    vi.advanceTimersByTime(1000);
  });

  return { network, handles };
}

function emitNicoToIframe(
  iframe: HTMLIFrameElement,
  eventName: string,
  data?: Record<string, unknown>
) {
  const playerId = new URL(iframe.src).searchParams.get('playerId');
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://embed.nicovideo.jp',
        data: {
          sourceConnectorType: 0,
          playerId,
          eventName,
          data,
        },
      })
    );
  });
}

function seekEventsSentBy(network: StarNetwork, senderId: string) {
  // Filter by messages we observed in bus traffic by checking senderId.
  return network.sent.filter(
    (m) => m.type === 'SEEK' && m.senderId === senderId
  );
}

describe('SEEK propagation over PeerJS star (integration)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    installYouTubeStub();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (window as unknown as { YT?: unknown }).YT;
  });

  it('propagates a host YouTube seek-bar jump to Controller and Viewer guests without a second host seek', async () => {
    const { network, handles } = await mountRoom('youtube');
    const hostPlayer = allYtPlayers[0];
    const ctrlPlayer = allYtPlayers[1];
    const viewerPlayer = allYtPlayers[2];

    hostPlayer.currentTime = 10;
    act(() => hostPlayer.emitState(YT_STATE.PLAYING));
    act(() => {
      hostPlayer.currentTime = 10.2;
      vi.advanceTimersByTime(200);
    });
    ctrlPlayer.seekTo.mockClear();
    viewerPlayer.seekTo.mockClear();
    hostPlayer.seekTo.mockClear();

    // Host drags iframe seek bar to 200s.
    hostPlayer.currentTime = 200;
    act(() => hostPlayer.emitState(YT_STATE.BUFFERING));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    hostPlayer.currentTime = 200.3;
    act(() => hostPlayer.emitState(YT_STATE.PLAYING));
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(seekEventsSentBy(network, 'host-1')).toHaveLength(1);
    // Neither guest echoed the remote seek back toward the host.
    expect(network.sent.filter((m) => m.type === 'SEEK')).toHaveLength(1);
    expect(ctrlPlayer.seekTo).toHaveBeenCalledWith(200, true);
    expect(viewerPlayer.seekTo).toHaveBeenCalledWith(200, true);
    // Host's local jump is not re-applied to itself by relay.
    expect(hostPlayer.seekTo).not.toHaveBeenCalled();
  });

  it('propagates a backward YouTube seek and a paused YouTube seek without flipping room playback state', async () => {
    const { network, handles } = await mountRoom('youtube');
    const hostPlayer = allYtPlayers[0];
    const ctrlPlayer = allYtPlayers[1];
    const viewerPlayer = allYtPlayers[2];

    hostPlayer.currentTime = 100;
    act(() => hostPlayer.emitState(YT_STATE.PLAYING));
    act(() => {
      hostPlayer.currentTime = 100.2;
      vi.advanceTimersByTime(200);
    });
    ctrlPlayer.seekTo.mockClear();
    viewerPlayer.seekTo.mockClear();

    // Backward jump of 3s (smaller than adaptive drift tolerance).
    hostPlayer.currentTime = 97;
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(ctrlPlayer.seekTo).toHaveBeenCalledWith(97, true);
    expect(viewerPlayer.seekTo).toHaveBeenCalledWith(97, true);

    // Now host pauses (explicit PAUSE -> guest pause) and seeks while paused.
    act(() => {
      handles['host-1'].roomSync.reportLocalEvent({
        kind: 'PAUSE',
        currentTime: 98,
      });
    });
    expect(handles['ctrl-1'].roomSync.isPlaying).toBe(false);
    ctrlPlayer.seekTo.mockClear();
    viewerPlayer.seekTo.mockClear();
    ctrlPlayer.seekTo.mockClear();

    hostPlayer.currentTime = 60;
    act(() => hostPlayer.emitState(YT_STATE.BUFFERING));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    act(() => hostPlayer.emitState(YT_STATE.PAUSED));
    act(() => {
      vi.advanceTimersByTime(100);
    });

    expect(ctrlPlayer.seekTo).toHaveBeenCalledWith(60, true);
    expect(viewerPlayer.seekTo).toHaveBeenCalledWith(60, true);
    // Seek did not flip guests or host back into playing.
    expect(handles['ctrl-1'].roomSync.isPlaying).toBe(false);
    expect(handles['viewer-1'].roomSync.isPlaying).toBe(false);
    expect(handles['host-1'].roomSync.isPlaying).toBe(false);
    void network;
  });

  it('relays a Controller guest YouTube seek via the host to the host and other guests, without double-seeking the sender', async () => {
    const { network, handles } = await mountRoom('youtube');
    const hostPlayer = allYtPlayers[0];
    const ctrlPlayer = allYtPlayers[1];
    const viewerPlayer = allYtPlayers[2];

    ctrlPlayer.currentTime = 20;
    act(() => ctrlPlayer.emitState(YT_STATE.PLAYING));
    act(() => {
      ctrlPlayer.currentTime = 20.2;
      vi.advanceTimersByTime(200);
    });
    hostPlayer.seekTo.mockClear();
    ctrlPlayer.seekTo.mockClear();
    viewerPlayer.seekTo.mockClear();
    network.sent.length = 0;

    // Controller drags its YouTube seek bar to 150s.
    ctrlPlayer.currentTime = 150;
    act(() => ctrlPlayer.emitState(YT_STATE.BUFFERING));
    act(() => {
      vi.advanceTimersByTime(250);
    });
    ctrlPlayer.currentTime = 150.2;
    act(() => ctrlPlayer.emitState(YT_STATE.PLAYING));

    // Guest sends SEEK to host; host applies and relays with relayedFrom.
    const relayed = network.sent.filter(
      (m): m is Extract<SyncMessage, { type: 'SEEK' }> =>
        m.type === 'SEEK' && m.senderId === 'host-1'
    );
    expect(relayed).toHaveLength(1);
    expect(relayed[0].relayedFrom).toBe('ctrl-1');
    expect(hostPlayer.seekTo).toHaveBeenCalledWith(150, true);
    expect(viewerPlayer.seekTo).toHaveBeenCalledWith(150, true);
    // Originating Controller already moved itself; relayed echo is ignored.
    expect(ctrlPlayer.seekTo).not.toHaveBeenCalled();
  });

  it('keeps Viewer local seek attempts from changing the host or other guests', async () => {
    const { network, handles } = await mountRoom('youtube');
    const hostPlayer = allYtPlayers[0];
    const ctrlPlayer = allYtPlayers[1];
    const viewerPlayer = allYtPlayers[2];

    // Simulate a Viewer event reaching reportLocalEvent despite the UI shield.
    hostPlayer.seekTo.mockClear();
    ctrlPlayer.seekTo.mockClear();
    viewerPlayer.seekTo.mockClear();
    network.sent.length = 0;

    act(() => {
      handles['viewer-1'].roomSync.reportLocalEvent({
        kind: 'SEEK',
        currentTime: 777,
      } satisfies LocalPlayerEvent);
    });

    expect(hostPlayer.seekTo).not.toHaveBeenCalled();
    expect(ctrlPlayer.seekTo).not.toHaveBeenCalled();
    expect(viewerPlayer.seekTo).not.toHaveBeenCalled();
    expect(network.sent.filter((m) => m.type === 'SEEK')).toHaveLength(0);
  });

  it('propagates a host Niconico native seek to guest players through SEEK', async () => {
    const { network } = await mountRoom('niconico');
    void network;
    const iframes = Array.from(
      document.querySelectorAll('iframe')
    ) as HTMLIFrameElement[];
    expect(iframes).toHaveLength(3);
    const [hostIframe, ctrlIframe, viewerIframe] = iframes;

    emitNicoToIframe(hostIframe, 'loadComplete');
    emitNicoToIframe(ctrlIframe, 'loadComplete');
    emitNicoToIframe(viewerIframe, 'loadComplete');
    emitNicoToIframe(hostIframe, 'playerStatusChange', { playerStatus: 2 });
    emitNicoToIframe(ctrlIframe, 'playerStatusChange', { playerStatus: 2 });
    emitNicoToIframe(viewerIframe, 'playerStatusChange', { playerStatus: 2 });

    const ctrlPost = vi.spyOn(ctrlIframe.contentWindow!, 'postMessage');
    const viewerPost = vi.spyOn(viewerIframe.contentWindow!, 'postMessage');
    const hostPost = vi.spyOn(hostIframe.contentWindow!, 'postMessage');

    // Host user drags Niconico seek bar to 88s.
    emitNicoToIframe(hostIframe, 'seekStatusChange', { seekStatus: 1 });
    emitNicoToIframe(hostIframe, 'seekStatusChange', { seekStatus: 2 });
    emitNicoToIframe(hostIframe, 'playerMetadataChange', { currentTime: 88000 });
    emitNicoToIframe(hostIframe, 'seekStatusChange', { seekStatus: 0 });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    const seekCommands = (spy: ReturnType<typeof vi.spyOn>) =>
      spy.mock.calls
        .map((c) => c[0] as { eventName?: string; data?: { time?: number } })
        .filter((m) => m.eventName === 'seek')
        .map((m) => m.data?.time);

    expect(seekCommands(ctrlPost)).toContain(88000);
    expect(seekCommands(viewerPost)).toContain(88000);
    // Host itself does not receive a redundant programmatic seek command.
    expect(seekCommands(hostPost)).toHaveLength(0);
  });
});
