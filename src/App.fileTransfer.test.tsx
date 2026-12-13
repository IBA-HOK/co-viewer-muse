/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { getMaxTransferBytes } from './transfer/fileTransfer';
import type { UseFileTransferOptions } from './hooks/useFileTransfer';
import type {
  FileTransferStatus,
  LocalMediaMeta,
  QueueItem,
  SyncMessage,
} from './types';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  sendTo: vi.fn(),
  peerTransport: null as unknown as Record<string, unknown>,
  mqttTransport: null as unknown as Record<string, unknown>,
  mqttOptions: null as unknown as {
    enabled?: boolean;
    onMessage?: (msg: SyncMessage, fromPeerId: string) => void;
  },
  peerOptions: null as unknown as {
    onMessage: (msg: SyncMessage, fromPeerId: string) => void;
    onConnected?: (host: boolean) => void;
  } | null,
  transferOptions: [] as UseFileTransferOptions[],
  playerProps: null as unknown as {
    localTransfer?: FileTransferStatus | null;
    localTransferEnabled?: boolean;
    localFileUrl?: string | null;
    onDismissLocalTransfer?: () => void;
  } | null,
  localFilePanelProps: null as unknown as {
    onAddFile?: (file: File, meta: LocalMediaMeta) => void;
  } | null,
}));

vi.mock('./hooks/usePeer', () => ({
  usePeer: (options: {
    onMessage: (msg: SyncMessage, fromPeerId: string) => void;
    onConnected?: (host: boolean) => void;
  }) => {
    mocks.peerOptions = options;
    return mocks.peerTransport;
  },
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
      dismiss: vi.fn(),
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
  Player: (props: NonNullable<typeof mocks.playerProps>) => {
    mocks.playerProps = props;
    return null;
  },
}));
vi.mock('./components/QueuePanel', () => ({ default: () => null }));
vi.mock('./components/ChatPanel', () => ({ default: () => null }));
vi.mock('./components/ParticipantList', () => ({ default: () => null }));
vi.mock('./components/VoiceChatPanel', () => ({ default: () => null }));
vi.mock('./components/BrowserPanel', () => ({ default: () => null }));
vi.mock('./components/LocalFilePanel', () => ({
  default: (props: NonNullable<typeof mocks.localFilePanelProps>) => {
    mocks.localFilePanelProps = props;
    return null;
  },
}));
vi.mock('./components/DriveModePanel', () => ({ default: () => null }));
vi.mock('./components/VolumeMixerPanel', () => ({ default: () => null }));
vi.mock('./components/JoinModal', () => ({ default: () => null }));
vi.mock('./components/InviteQRModal', () => ({ default: () => null }));

import App from './App';

function makeTransport(
  topology: 'star' | 'bus',
  connected = true,
  isHost = true
) {
  return {
    isHost,
    myId: isHost ? 'host-1' : 'guest-1',
    roomId: isHost ? 'room-1' : 'host-1',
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

function tooLargeMeta(fileName = 'huge.mp4'): LocalMediaMeta {
  return {
    fileName,
    sizeBytes: getMaxTransferBytes() + 1,
    durationSec: 1,
    mimeType: 'video/mp4',
  };
}

function localQueueMessage(meta: LocalMediaMeta): SyncMessage {
  const item: QueueItem = {
    id: 'local:aaaaaaaa',
    platform: 'local',
    videoId: 'aaaaaaaa',
    addedBy: 'Host',
    local: meta,
  };
  return {
    type: 'QUEUE_UPDATE',
    queue: [item],
    currentId: item.id,
    currentTime: 0,
    senderId: 'host-1',
  };
}

async function addHostLocalFile(meta: LocalMediaMeta) {
  const file = new File(['too-large'], meta.fileName, { type: meta.mimeType });
  await act(async () => {
    mocks.localFilePanelProps!.onAddFile!(file, meta);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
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
    mocks.localFilePanelProps = null;
    mocks.mqttOptions = null;
    mocks.peerOptions = null;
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
    // The host holds the file itself, so it never shows the receive UI.
    expect(mocks.playerProps?.localTransferEnabled).toBe(false);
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
    // The host holds the file itself, so it never shows the receive UI.
    expect(mocks.playerProps?.localTransferEnabled).toBe(false);
  });

  it('does not create a too-large receive error for the PeerJS host', async () => {
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';

    render(<App />);
    expect(mocks.peerOptions).not.toBeNull();

    act(() => {
      mocks.peerOptions!.onConnected?.(true);
    });
    await addHostLocalFile(tooLargeMeta());

    expect(mocks.playerProps?.localTransfer).toEqual({ phase: 'idle' });
    expect(mocks.playerProps?.localTransferEnabled).toBe(false);
  });

  it('keeps the too-large fallback for a PeerJS guest', () => {
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';
    mocks.peerTransport = makeTransport('star', true, false);

    render(<App />);
    expect(mocks.peerOptions).not.toBeNull();

    act(() => {
      mocks.peerOptions!.onConnected?.(false);
    });
    act(() => {
      mocks.peerOptions!.onMessage(
        localQueueMessage(tooLargeMeta()),
        'host-1'
      );
    });

    expect(mocks.playerProps?.localTransfer).toMatchObject({
      phase: 'error',
      fallbackToManual: true,
      message:
        'ファイルが大きすぎるため自動受信できません。各自の端末でファイルを選択してください。',
    });
  });

  it('dismisses the too-large fallback once a preview file is selected', () => {
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';
    mocks.peerTransport = makeTransport('star', true, false);

    render(<App />);
    expect(mocks.peerOptions).not.toBeNull();

    const meta = tooLargeMeta();
    act(() => {
      mocks.peerOptions!.onConnected?.(false);
    });
    act(() => {
      mocks.peerOptions!.onMessage(localQueueMessage(meta), 'host-1');
    });

    expect(mocks.playerProps?.localTransfer).toMatchObject({
      phase: 'error',
      fallbackToManual: true,
    });

    const options = mocks.transferOptions[mocks.transferOptions.length - 1];
    act(() => {
      options.onFileReceived(
        'aaaaaaaa',
        new File(['preview'], meta.fileName, { type: meta.mimeType }),
        meta
      );
    });

    expect(mocks.playerProps?.localFileUrl).toBeTruthy();
    expect(mocks.playerProps?.localTransfer).toMatchObject({
      phase: 'error',
      fallbackToManual: true,
    });

    act(() => {
      mocks.playerProps!.onDismissLocalTransfer!();
    });

    expect(mocks.playerProps?.localTransfer).toEqual({ phase: 'idle' });
    expect(mocks.playerProps?.localFileUrl).toBeTruthy();
  });

  it('does not create a too-large receive error for the MQTT host', async () => {
    mocks.mqttTransport = makeTransport('bus', true);

    render(<App />);

    await addHostLocalFile(tooLargeMeta());

    expect(mocks.playerProps?.localTransfer).toEqual({ phase: 'idle' });
    expect(mocks.playerProps?.localTransferEnabled).toBe(false);
  });

  it('does not create a too-large receive error for an MQTT guest', () => {
    mocks.mqttTransport = makeTransport('bus', true, false);

    render(<App />);
    expect(mocks.mqttOptions).not.toBeNull();

    act(() => {
      mocks.mqttOptions!.onMessage!(
        localQueueMessage(tooLargeMeta()),
        'host-1'
      );
    });

    expect(mocks.playerProps?.localTransfer).toEqual({ phase: 'idle' });
    expect(mocks.playerProps?.localTransferEnabled).toBe(false);
  });

  it('does not request state when a background prefetch finishes receiving', () => {
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';
    mocks.peerTransport = makeTransport('star', true, false);

    render(<App />);
    expect(mocks.peerOptions).not.toBeNull();

    const meta = (fileName: string): LocalMediaMeta => ({
      fileName,
      sizeBytes: 4,
      durationSec: 1,
      mimeType: 'video/mp4',
    });
    const itemA: QueueItem = {
      id: 'local:aaaaaaaa',
      platform: 'local',
      videoId: 'aaaaaaaa',
      addedBy: 'Host',
      local: meta('a.mp4'),
    };
    const itemB: QueueItem = {
      id: 'local:bbbbbbbb',
      platform: 'local',
      videoId: 'bbbbbbbb',
      addedBy: 'Host',
      local: meta('b.mp4'),
    };
    const queue = [itemA, itemB];

    act(() => {
      mocks.peerOptions!.onConnected?.(false);
    });
    act(() => {
      mocks.peerOptions!.onMessage(
        {
          type: 'QUEUE_UPDATE',
          queue,
          currentId: itemA.id,
          currentTime: 12,
          senderId: 'host-1',
        },
        'host-1'
      );
    });
    mocks.broadcast.mockClear();
    expect(
      mocks.transferOptions[mocks.transferOptions.length - 1]?.activeVideoId
    ).toBe('aaaaaaaa');

    const options = mocks.transferOptions[mocks.transferOptions.length - 1];
    act(() => {
      options.onFileReceived('bbbbbbbb', new File(['bbbb'], 'b.mp4'), meta('b.mp4'));
    });
    expect(
      mocks.broadcast.mock.calls.some(
        ([msg]) => (msg as SyncMessage).type === 'REQUEST_STATE'
      )
    ).toBe(false);

    act(() => {
      options.onFileReceived('aaaaaaaa', new File(['aaaa'], 'a.mp4'), meta('a.mp4'));
    });
    expect(
      mocks.broadcast.mock.calls.filter(
        ([msg]) => (msg as SyncMessage).type === 'REQUEST_STATE'
      )
    ).toHaveLength(1);
  });

  it('drops the streaming local-file entry when the transfer hook ends the stream', () => {
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';
    mocks.peerTransport = makeTransport('star', true, false);

    render(<App />);
    expect(mocks.peerOptions).not.toBeNull();

    const localMeta: LocalMediaMeta = {
      fileName: 'a.mp4',
      sizeBytes: 4,
      durationSec: 1,
      mimeType: 'video/mp4',
    };
    const item: QueueItem = {
      id: 'local:aaaaaaaa',
      platform: 'local',
      videoId: 'aaaaaaaa',
      addedBy: 'Host',
      local: localMeta,
    };

    act(() => {
      mocks.peerOptions!.onConnected?.(false);
    });
    act(() => {
      mocks.peerOptions!.onMessage(
        {
          type: 'QUEUE_UPDATE',
          queue: [item],
          currentId: item.id,
          currentTime: 0,
          senderId: 'host-1',
        },
        'host-1'
      );
    });

    const options = mocks.transferOptions[mocks.transferOptions.length - 1];
    act(() => {
      options.onStreamingReady?.('aaaaaaaa', 'blob:stream', localMeta);
    });
    expect(mocks.playerProps?.localFileUrl).toBe('blob:stream');

    act(() => {
      options.onStreamingEnded?.('aaaaaaaa');
    });
    expect(mocks.playerProps?.localFileUrl).toBeNull();
  });
});
