/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type {
  LocalMediaIntegrity,
  LocalMediaMeta,
  QueueItem,
  SyncMessage,
} from './types';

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
    onSelectLocalFile?: (file: File) => void;
    localFileUrl?: string | null;
    localError?: string | null;
    localMatch?: { message: string | null } | null;
  } | null,
  probeLocalMedia: vi.fn(),
}));

vi.mock('./localFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./localFile')>();
  return { ...actual, probeLocalMedia: mocks.probeLocalMedia };
});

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
  Player: (props: {
    onSelectLocalFile?: (file: File) => void;
    localFileUrl?: string | null;
    localError?: string | null;
    localMatch?: { message: string | null } | null;
  }) => {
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
import { computeLocalMediaIntegrity } from './localFile';

const VIDEO_ID = 'abcdefgh';
const ITEM_ID = `local:${VIDEO_ID}`;

function transport(isHost: boolean) {
  return {
    isHost,
    myId: isHost ? 'host-1' : 'guest-1',
    roomId: isHost ? 'room-1' : 'host-1',
    connected: true,
    topology: 'star',
    broadcast: mocks.broadcast,
    sendTo: mocks.sendTo,
    reconnect: vi.fn(),
    callPeer: vi.fn(() => null),
    onCall: vi.fn(),
  };
}

function hostMeta(
  file: File,
  integrity?: LocalMediaIntegrity
): LocalMediaMeta {
  return {
    fileName: file.name,
    sizeBytes: file.size,
    durationSec: 12,
    mimeType: file.type,
    ...(integrity ? { integrity } : {}),
  };
}

function queueUpdate(meta: LocalMediaMeta): SyncMessage {
  const item: QueueItem = {
    id: ITEM_ID,
    platform: 'local',
    videoId: VIDEO_ID,
    addedBy: 'Host',
    local: meta,
  };
  return {
    type: 'QUEUE_UPDATE',
    queue: [item],
    currentId: ITEM_ID,
    currentTime: 0,
    senderId: 'host-1',
  };
}

async function mountGuestWithHostFile(meta: LocalMediaMeta) {
  render(<App />);
  expect(mocks.peerOptions).not.toBeNull();

  act(() => {
    mocks.peerOptions!.onConnected?.(false);
  });
  act(() => {
    mocks.peerOptions!.onMessage(queueUpdate(meta), 'host-1');
  });

  await waitFor(() => {
    expect(mocks.playerProps?.onSelectLocalFile).toBeTypeOf('function');
  });
}

async function selectFile(file: File) {
  await act(async () => {
    mocks.playerProps!.onSelectLocalFile!(file);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function makeFile(bytes: Uint8Array): File {
  return new File([bytes], 'sample.mp4', { type: 'video/mp4' });
}

describe('App · manual local file selection verifies host integrity', () => {
  const originalTransport = import.meta.env.VITE_TRANSPORT;

  beforeEach(() => {
    localStorage.setItem('co-viewer:nickname', 'Guest');
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    (import.meta.env as Record<string, unknown>).VITE_TRANSPORT = 'peerjs';
    mocks.broadcast.mockReset();
    mocks.sendTo.mockReset();
    mocks.playerProps = null;
    mocks.peerOptions = null;
    mocks.peerTransport = transport(false);
    mocks.mqttTransport = transport(false);
    mocks.probeLocalMedia.mockReset();
    mocks.probeLocalMedia.mockImplementation(async (file: File) => ({
      fileName: file.name,
      sizeBytes: file.size,
      durationSec: 12,
      mimeType: file.type,
    }));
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

  it('binds the same bytes when the host shared an integrity fingerprint', async () => {
    const file = makeFile(new Uint8Array(256 * 1024).fill(5));
    const integrity = await computeLocalMediaIntegrity(file);
    await mountGuestWithHostFile(hostMeta(file, integrity));

    await selectFile(file);

    await waitFor(() => {
      expect(mocks.playerProps?.localFileUrl).toBe('blob:test');
    });
    expect(mocks.playerProps?.localError).toBeNull();
  });

  it('rejects a same-size / duration / name file whose sampled bytes differ', async () => {
    const bytes = new Uint8Array(256 * 1024).fill(5);
    const file = makeFile(bytes);
    const integrity = await computeLocalMediaIntegrity(file);
    await mountGuestWithHostFile(hostMeta(file, integrity));

    const editedBytes = new Uint8Array(bytes);
    // Change an inner sample byte: the old metadata-only comparison would bind.
    editedBytes[integrity.offsets[1] + 100] ^= 0xff;
    const edited = makeFile(editedBytes);
    expect(edited.size).toBe(file.size);
    expect(edited.name).toBe(file.name);

    await selectFile(edited);

    await waitFor(() => {
      expect(mocks.playerProps?.localError).toBe(
        'ホストのファイルと内容が一致しません。別のファイルを選択してください。'
      );
    });
    expect(mocks.playerProps?.localFileUrl).toBeNull();
  });

  it('falls back to metadata matching when the host has no integrity', async () => {
    const file = makeFile(new Uint8Array(1024).fill(5));
    await mountGuestWithHostFile(hostMeta(file));

    await selectFile(file);

    await waitFor(() => {
      expect(mocks.playerProps?.localFileUrl).toBe('blob:test');
    });
    expect(mocks.playerProps?.localError).toBeNull();
  });

  it('falls back to metadata matching when hashing is unavailable', async () => {
    const file = makeFile(new Uint8Array(1024).fill(5));
    const integrity = await computeLocalMediaIntegrity(file);
    await mountGuestWithHostFile(hostMeta(file, integrity));

    // Simulate an insecure context / old browser without WebCrypto.
    vi.stubGlobal('crypto', {});

    await selectFile(file);

    await waitFor(() => {
      expect(mocks.playerProps?.localFileUrl).toBe('blob:test');
    });
    expect(mocks.playerProps?.localMatch?.message).toContain(
      '内容を照合できないためメタデータで判定しました'
    );
  });
});
