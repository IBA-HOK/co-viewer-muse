/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { LocalMediaMeta, QueueItem, SyncMessage } from './types';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  sendTo: vi.fn(),
  peerTransport: null as unknown as Record<string, unknown>,
  mqttTransport: null as unknown as Record<string, unknown>,
  peerOptions: null as unknown as {
    onMessage: (msg: SyncMessage, fromPeerId: string) => void;
    onConnected?: (host: boolean) => void;
  } | null,
  playerProps: null as unknown as {
    currentId?: string | null;
    queue?: QueueItem[];
    localMatch?: {
      status: string;
      suppressEnd: boolean;
      message: string | null;
    } | null;
    reportLocalEvent?: (e: { kind: 'END' }) => void;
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
  useMqttTransport: () => mocks.mqttTransport,
}));

vi.mock('./hooks/useFileTransfer', () => ({
  useFileTransfer: () => ({
    status: { phase: 'idle' },
    previewStatus: { phase: 'idle' },
    prefetchStatus: { phase: 'idle' },
    retry: vi.fn(),
    cancel: vi.fn(),
  }),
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

function hostTransport() {
  return {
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
}

function makeFile(name: string, byte: number): File {
  return new File([new Uint8Array(1024).fill(byte)], name, {
    type: 'video/webm',
  });
}

function metaFor(file: File): LocalMediaMeta {
  return {
    fileName: file.name,
    sizeBytes: file.size,
    durationSec: 0,
    mimeType: file.type,
  };
}

async function addFile(file: File) {
  await act(async () => {
    mocks.localFilePanelProps!.onAddFile!(file, metaFor(file));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe('App · host local file with an unknown duration', () => {
  const originalTransport = import.meta.env.VITE_TRANSPORT;

  beforeEach(() => {
    localStorage.setItem('co-viewer:nickname', 'Host');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';
    mocks.broadcast.mockReset();
    mocks.sendTo.mockReset();
    mocks.playerProps = null;
    mocks.localFilePanelProps = null;
    mocks.peerOptions = null;
    mocks.peerTransport = hostTransport();
    mocks.mqttTransport = hostTransport();
    URL.createObjectURL = vi.fn(() => 'blob:test');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = originalTransport;
  });

  it('does not suppress END and advances to the next item', async () => {
    render(<App />);
    expect(mocks.peerOptions).not.toBeNull();

    act(() => {
      mocks.peerOptions!.onConnected?.(true);
    });
    await waitFor(() => {
      expect(mocks.localFilePanelProps?.onAddFile).toBeTypeOf('function');
    });

    const first = makeFile('first.webm', 1);
    await addFile(first);

    await waitFor(() => {
      expect(mocks.playerProps?.localMatch).toBeTruthy();
    });
    expect(mocks.playerProps!.localMatch).toMatchObject({
      status: 'exact',
      suppressEnd: false,
      message: null,
    });
    const firstId = mocks.playerProps!.currentId;

    const second = makeFile('second.webm', 2);
    await addFile(second);

    await waitFor(() => {
      expect(mocks.playerProps?.queue).toHaveLength(2);
    });
    expect(mocks.playerProps!.currentId).toBe(firstId);

    act(() => {
      mocks.playerProps!.reportLocalEvent!({ kind: 'END' });
    });

    await waitFor(() => {
      expect(mocks.playerProps!.currentId).not.toBe(firstId);
    });
    expect(mocks.playerProps!.currentId).toBe(
      mocks.playerProps!.queue![1].id
    );
  });
});
