import { describe, expect, it } from 'vitest';
import {
  isValidSyncMessage,
  MAX_CHAT_NAME_LENGTH,
  MAX_CHAT_TEXT_LENGTH,
  MAX_SYNC_ADDED_BY_LENGTH,
  MAX_SYNC_DISPLAY_NAME_LENGTH,
  MAX_SYNC_PARTICIPANTS,
  MAX_SYNC_PEER_ID_LENGTH,
  MAX_SYNC_QUEUE_ID_LENGTH,
  MAX_SYNC_QUEUE_ITEMS,
  MAX_SYNC_VIDEO_ID_LENGTH,
  type Participant,
  type QueueItem,
  type SyncMessage,
} from './index';

const QUEUE: QueueItem[] = [
  {
    id: 'youtube:abc123def45',
    platform: 'youtube',
    videoId: 'abc123def45',
    addedBy: 'Host',
  },
];

const PARTICIPANTS: Participant[] = [
  { peerId: 'host-1', name: 'Host', isHost: true, role: 'Host' },
  { peerId: 'guest-1', name: 'Guest', isHost: false, role: 'Viewer' },
];

const VALID_MESSAGES: SyncMessage[] = [
  { type: 'PLAY', currentTime: 1, senderId: 'peer-1' },
  { type: 'PAUSE', currentTime: 2, senderId: 'peer-1' },
  { type: 'SEEK', currentTime: 3, senderId: 'peer-1' },
  {
    type: 'PLAY',
    currentTime: 1,
    senderId: 'host-1',
    relayedFrom: 'peer-1',
  },
  {
    type: 'PAUSE',
    currentTime: 2,
    senderId: 'host-1',
    relayedFrom: 'peer-1',
  },
  {
    type: 'SEEK',
    currentTime: 3,
    senderId: 'host-1',
    relayedFrom: 'peer-1',
  },
  {
    type: 'SYNC_PING',
    currentTime: 4,
    isPlaying: true,
    senderId: 'peer-1',
  },
  {
    type: 'SYNC_PING',
    currentTime: 5,
    isPlaying: false,
    sentAt: 1_700_000_000_000,
    senderId: 'peer-1',
  },
  {
    type: 'SYNC_PING',
    currentTime: 6,
    isPlaying: true,
    buffering: true,
    senderId: 'peer-1',
  },
  {
    type: 'SYNC_PING',
    currentTime: 7,
    isPlaying: true,
    buffering: false,
    senderId: 'peer-1',
  },
  {
    type: 'ROLE_UPDATE',
    targetPeerId: 'guest-1',
    role: 'Controller',
    senderId: 'host-1',
  },
  { type: 'PARTICIPANTS', participants: PARTICIPANTS, senderId: 'host-1' },
  { type: 'REQUEST_STATE', senderId: 'guest-1' },
  {
    type: 'QUEUE_UPDATE',
    queue: QUEUE,
    currentId: QUEUE[0].id,
    currentTime: 6,
    senderId: 'host-1',
  },
  {
    type: 'QUEUE_UPDATE',
    queue: [],
    currentId: null,
    currentTime: 0,
    restart: true,
    senderId: 'host-1',
  },
  {
    type: 'QUEUE_UPDATE',
    queue: QUEUE,
    currentId: QUEUE[0].id,
    currentTime: 6,
    senderId: 'host-1',
    relayedFrom: 'guest-1',
  },
  {
    type: 'STATE_SNAPSHOT',
    platform: 'youtube',
    videoId: 'abc123def45',
    currentTime: 7,
    isPlaying: true,
    queue: QUEUE,
    currentId: QUEUE[0].id,
    senderId: 'host-1',
  },
  { type: 'NAME_UPDATE', peerId: 'peer-1', name: 'Alice', senderId: 'peer-1' },
  { type: 'VC_STATE', active: true, senderId: 'host-1' },
  { type: 'VC_PEER', peerId: 'guest-1', inVc: true, senderId: 'guest-1' },
  {
    type: 'DRIVE_MODE',
    enabled: true,
    audioOnly: false,
    senderId: 'host-1',
  },
  {
    type: 'CHAT_MESSAGE',
    peerId: 'guest-1',
    name: 'Guest',
    text: 'hello',
    timestamp: 8,
    senderId: 'guest-1',
  },
];

describe('isValidSyncMessage', () => {
  it.each(VALID_MESSAGES)('accepts a valid $type message', (message) => {
    expect(isValidSyncMessage(message)).toBe(true);
  });

  it('accepts chat text at the length limit and names at the name limit', () => {
    expect(
      isValidSyncMessage({
        type: 'CHAT_MESSAGE',
        peerId: 'guest-1',
        name: 'n'.repeat(MAX_CHAT_NAME_LENGTH),
        text: 'x'.repeat(MAX_CHAT_TEXT_LENGTH),
        timestamp: 9,
        senderId: 'guest-1',
      })
    ).toBe(true);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'PLAY'],
    ['an object without a type', { senderId: 'peer-1' }],
    ['an object with an unknown type', { type: 'NOT_A_SYNC_MESSAGE' }],
  ])('rejects %s', (_label, value) => {
    expect(isValidSyncMessage(value)).toBe(false);
  });

  it.each([
    ['PLAY missing senderId', { type: 'PLAY', currentTime: 1 }],
    ['PLAY with a non-finite currentTime', { type: 'PLAY', currentTime: Infinity, senderId: 'peer-1' }],
    ['PAUSE with a string currentTime', { type: 'PAUSE', currentTime: '1', senderId: 'peer-1' }],
    ['SEEK missing currentTime', { type: 'SEEK', senderId: 'peer-1' }],
    [
      'PLAY with a non-string relayedFrom',
      { type: 'PLAY', currentTime: 1, relayedFrom: 1, senderId: 'peer-1' },
    ],
    [
      'PAUSE with a non-string relayedFrom',
      { type: 'PAUSE', currentTime: 1, relayedFrom: true, senderId: 'peer-1' },
    ],
    [
      'SEEK with a non-string relayedFrom',
      { type: 'SEEK', currentTime: 1, relayedFrom: {}, senderId: 'peer-1' },
    ],
    [
      'SYNC_PING missing isPlaying',
      { type: 'SYNC_PING', currentTime: 1, senderId: 'peer-1' },
    ],
    [
      'SYNC_PING with a string sentAt',
      { type: 'SYNC_PING', currentTime: 1, isPlaying: true, sentAt: 'now', senderId: 'peer-1' },
    ],
    [
      'SYNC_PING with a non-boolean buffering',
      {
        type: 'SYNC_PING',
        currentTime: 1,
        isPlaying: true,
        buffering: 'yes',
        senderId: 'peer-1',
      },
    ],
    [
      'PARTICIPANTS with a non-array payload',
      { type: 'PARTICIPANTS', participants: {}, senderId: 'host-1' },
    ],
    [
      'PARTICIPANTS with an invalid participant role',
      {
        type: 'PARTICIPANTS',
        participants: [{ peerId: 'guest-1', name: 'Guest', isHost: false, role: 'Owner' }],
        senderId: 'host-1',
      },
    ],
    [
      'PARTICIPANTS with a non-boolean isHost',
      {
        type: 'PARTICIPANTS',
        participants: [{ peerId: 'guest-1', name: 'Guest', isHost: 'no', role: 'Viewer' }],
        senderId: 'host-1',
      },
    ],
    [
      'QUEUE_UPDATE missing queue',
      { type: 'QUEUE_UPDATE', currentId: null, currentTime: 0, senderId: 'host-1' },
    ],
    [
      'QUEUE_UPDATE with an invalid queue item platform',
      {
        type: 'QUEUE_UPDATE',
        queue: [{ id: 'vimeo:1', platform: 'vimeo', videoId: '1', addedBy: 'Host' }],
        currentId: 'vimeo:1',
        currentTime: 0,
        senderId: 'host-1',
      },
    ],
    [
      'QUEUE_UPDATE with an invalid currentId',
      { type: 'QUEUE_UPDATE', queue: QUEUE, currentId: 1, currentTime: 0, senderId: 'host-1' },
    ],
    [
      'QUEUE_UPDATE with an invalid restart',
      {
        type: 'QUEUE_UPDATE',
        queue: QUEUE,
        currentId: QUEUE[0].id,
        currentTime: 0,
        restart: 'yes',
        senderId: 'host-1',
      },
    ],
    [
      'QUEUE_UPDATE with a non-string relayedFrom',
      {
        type: 'QUEUE_UPDATE',
        queue: QUEUE,
        currentId: QUEUE[0].id,
        currentTime: 0,
        senderId: 'host-1',
        relayedFrom: 1,
      },
    ],
    [
      'STATE_SNAPSHOT with a non-boolean isPlaying',
      {
        type: 'STATE_SNAPSHOT',
        platform: 'youtube',
        videoId: 'abc123def45',
        currentTime: 1,
        isPlaying: 'yes',
        queue: QUEUE,
        currentId: QUEUE[0].id,
        senderId: 'host-1',
      },
    ],
    [
      'STATE_SNAPSHOT with an invalid platform',
      {
        type: 'STATE_SNAPSHOT',
        platform: 'vimeo',
        videoId: 'abc123def45',
        currentTime: 1,
        isPlaying: true,
        queue: QUEUE,
        currentId: QUEUE[0].id,
        senderId: 'host-1',
      },
    ],
    [
      'NAME_UPDATE with a non-string name',
      { type: 'NAME_UPDATE', peerId: 'peer-1', name: 1, senderId: 'peer-1' },
    ],
    [
      'VC_PEER with a non-boolean inVc',
      { type: 'VC_PEER', peerId: 'guest-1', inVc: 'yes', senderId: 'guest-1' },
    ],
    [
      'DRIVE_MODE missing audioOnly',
      { type: 'DRIVE_MODE', enabled: true, senderId: 'host-1' },
    ],
    [
      'VC_STATE with a non-boolean active',
      { type: 'VC_STATE', active: 'yes', senderId: 'host-1' },
    ],
    [
      'CHAT_MESSAGE with a non-string text',
      {
        type: 'CHAT_MESSAGE',
        peerId: 'guest-1',
        name: 'Guest',
        text: 1,
        timestamp: 1,
        senderId: 'guest-1',
      },
    ],
    [
      'CHAT_MESSAGE with a non-finite timestamp',
      {
        type: 'CHAT_MESSAGE',
        peerId: 'guest-1',
        name: 'Guest',
        text: 'hello',
        timestamp: Infinity,
        senderId: 'guest-1',
      },
    ],
    [
      'CHAT_MESSAGE with text over the limit',
      {
        type: 'CHAT_MESSAGE',
        peerId: 'guest-1',
        name: 'Guest',
        text: 'x'.repeat(MAX_CHAT_TEXT_LENGTH + 1),
        timestamp: 1,
        senderId: 'guest-1',
      },
    ],
    [
      'CHAT_MESSAGE with a name over the limit',
      {
        type: 'CHAT_MESSAGE',
        peerId: 'guest-1',
        name: 'n'.repeat(MAX_CHAT_NAME_LENGTH + 1),
        text: 'hello',
        timestamp: 1,
        senderId: 'guest-1',
      },
    ],
  ])('rejects %s', (_label, value) => {
    expect(isValidSyncMessage(value)).toBe(false);
  });
});

describe('isValidSyncMessage · array length limits', () => {
  function makeQueue(length: number): QueueItem[] {
    return Array.from({ length }, (_, index) => ({
      id: `youtube:video${index}`,
      platform: 'youtube' as const,
      videoId: `video${index}`,
      addedBy: 'Host',
    }));
  }

  function makeParticipants(length: number): Participant[] {
    return Array.from({ length }, (_, index) => ({
      peerId: `peer-${index}`,
      name: `Peer ${index}`,
      isHost: index === 0,
      role: index === 0 ? ('Host' as const) : ('Viewer' as const),
    }));
  }

  it(`accepts a QUEUE_UPDATE with exactly MAX_SYNC_QUEUE_ITEMS (${MAX_SYNC_QUEUE_ITEMS}) items`, () => {
    const queue = makeQueue(MAX_SYNC_QUEUE_ITEMS);
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue,
        currentId: queue[0].id,
        currentTime: 0,
        senderId: 'host-1',
      })
    ).toBe(true);
  });

  it('rejects a QUEUE_UPDATE with one item over MAX_SYNC_QUEUE_ITEMS', () => {
    const queue = makeQueue(MAX_SYNC_QUEUE_ITEMS + 1);
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue,
        currentId: queue[0].id,
        currentTime: 0,
        senderId: 'host-1',
      })
    ).toBe(false);
  });

  it(`accepts PARTICIPANTS with exactly MAX_SYNC_PARTICIPANTS (${MAX_SYNC_PARTICIPANTS}) entries`, () => {
    const participants = makeParticipants(MAX_SYNC_PARTICIPANTS);
    expect(
      isValidSyncMessage({
        type: 'PARTICIPANTS',
        participants,
        senderId: 'host-1',
      })
    ).toBe(true);
  });

  it('rejects PARTICIPANTS with one entry over MAX_SYNC_PARTICIPANTS', () => {
    const participants = makeParticipants(MAX_SYNC_PARTICIPANTS + 1);
    expect(
      isValidSyncMessage({
        type: 'PARTICIPANTS',
        participants,
        senderId: 'host-1',
      })
    ).toBe(false);
  });

  it('rejects a STATE_SNAPSHOT with an over-limit queue', () => {
    const queue = makeQueue(MAX_SYNC_QUEUE_ITEMS + 1);
    expect(
      isValidSyncMessage({
        type: 'STATE_SNAPSHOT',
        platform: 'youtube',
        videoId: 'abc123def45',
        currentTime: 0,
        isPlaying: false,
        queue,
        currentId: queue[0].id,
        senderId: 'host-1',
      })
    ).toBe(false);
  });

  it('still accepts ordinary small queue and participant lists', () => {
    const queue = makeQueue(3);
    const participants = makeParticipants(3);
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue,
        currentId: queue[0].id,
        currentTime: 0,
        senderId: 'host-1',
      })
    ).toBe(true);
    expect(
      isValidSyncMessage({
        type: 'PARTICIPANTS',
        participants,
        senderId: 'host-1',
      })
    ).toBe(true);
  });
});

describe('isValidSyncMessage · local file metadata', () => {
  const LOCAL_META = {
    fileName: 'holiday.mp4',
    sizeBytes: 123456,
    durationSec: 90,
    mimeType: 'video/mp4',
  };
  const LOCAL_ITEM: QueueItem = {
    id: 'local:local-abcdefgh',
    platform: 'local',
    videoId: 'local-abcdefgh',
    addedBy: 'Host',
    local: LOCAL_META,
  };
  const LOCAL_QUEUE = [LOCAL_ITEM];

  it('accepts a local QUEUE_UPDATE', () => {
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue: LOCAL_QUEUE,
        currentId: LOCAL_ITEM.id,
        currentTime: 10,
        senderId: 'host-1',
      })
    ).toBe(true);
  });

  it('accepts a local STATE_SNAPSHOT', () => {
    expect(
      isValidSyncMessage({
        type: 'STATE_SNAPSHOT',
        platform: 'local',
        videoId: LOCAL_ITEM.videoId,
        currentTime: 10,
        isPlaying: true,
        queue: LOCAL_QUEUE,
        currentId: LOCAL_ITEM.id,
        senderId: 'host-1',
      })
    ).toBe(true);
  });

  it('accepts sampled integrity metadata used by the file transfer', () => {
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue: [
          {
            ...LOCAL_ITEM,
            local: {
              ...LOCAL_META,
              integrity: {
                algorithm: 'SHA-256',
                sampleSize: 65536,
                offsets: [0, 100],
                hashes: ['a'.repeat(64), 'b'.repeat(64)],
              },
            },
          },
        ],
        currentId: LOCAL_ITEM.id,
        currentTime: 10,
        senderId: 'host-1',
      })
    ).toBe(true);
  });

  it.each([
    [
      'an unsupported integrity algorithm',
      { algorithm: 'MD5', sampleSize: 65536, offsets: [0], hashes: ['a'.repeat(64)] },
    ],
    [
      'a malformed sample hash',
      { algorithm: 'SHA-256', sampleSize: 65536, offsets: [0], hashes: ['xyz'] },
    ],
    [
      'mismatched offsets and hashes',
      {
        algorithm: 'SHA-256',
        sampleSize: 65536,
        offsets: [0, 10],
        hashes: ['a'.repeat(64)],
      },
    ],
  ])('rejects local metadata with %s', (_label, integrity) => {
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue: [{ ...LOCAL_ITEM, local: { ...LOCAL_META, integrity } }],
        currentId: LOCAL_ITEM.id,
        currentTime: 0,
        senderId: 'host-1',
      })
    ).toBe(false);
  });

  it('still accepts existing platforms without a local field', () => {
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue: QUEUE,
        currentId: QUEUE[0].id,
        currentTime: 0,
        senderId: 'host-1',
      })
    ).toBe(true);
  });

  it('ignores a stray local field on a non-local item', () => {
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue: [{ ...QUEUE[0], local: LOCAL_META }],
        currentId: QUEUE[0].id,
        currentTime: 0,
        senderId: 'host-1',
      })
    ).toBe(true);
  });

  it.each([
    ['missing local metadata', { ...LOCAL_ITEM, local: undefined }],
    ['an empty file name', { ...LOCAL_ITEM, local: { ...LOCAL_META, fileName: '' } }],
    [
      'an over-long file name',
      { ...LOCAL_ITEM, local: { ...LOCAL_META, fileName: 'n'.repeat(256) } },
    ],
    [
      'a negative size',
      { ...LOCAL_ITEM, local: { ...LOCAL_META, sizeBytes: -1 } },
    ],
    [
      'a non-integer size',
      { ...LOCAL_ITEM, local: { ...LOCAL_META, sizeBytes: 1.5 } },
    ],
    [
      'a non-finite duration',
      { ...LOCAL_ITEM, local: { ...LOCAL_META, durationSec: Infinity } },
    ],
    [
      'an over-long duration',
      { ...LOCAL_ITEM, local: { ...LOCAL_META, durationSec: 86401 } },
    ],
    [
      'an over-long MIME type',
      { ...LOCAL_ITEM, local: { ...LOCAL_META, mimeType: 'x'.repeat(101) } },
    ],
    [
      'a path-like videoId',
      { ...LOCAL_ITEM, videoId: '../../etc/passwd' },
    ],
    ['a too-short videoId', { ...LOCAL_ITEM, videoId: 'abc' }],
  ])('rejects a local item with %s', (_label, item) => {
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue: [item],
        currentId: LOCAL_ITEM.id,
        currentTime: 0,
        senderId: 'host-1',
      })
    ).toBe(false);
  });

  it('rejects a local STATE_SNAPSHOT with an unsafe videoId', () => {
    expect(
      isValidSyncMessage({
        type: 'STATE_SNAPSHOT',
        platform: 'local',
        videoId: '../secret',
        currentTime: 0,
        isPlaying: false,
        queue: LOCAL_QUEUE,
        currentId: LOCAL_ITEM.id,
        senderId: 'host-1',
      })
    ).toBe(false);
  });
});

describe('isValidSyncMessage · per-field length limits', () => {
  const LIMIT_QUEUE_ITEM: QueueItem = {
    id: 'q'.repeat(MAX_SYNC_QUEUE_ID_LENGTH),
    platform: 'youtube',
    videoId: 'v'.repeat(MAX_SYNC_VIDEO_ID_LENGTH),
    addedBy: 'a'.repeat(MAX_SYNC_ADDED_BY_LENGTH),
  };
  const LIMIT_PARTICIPANT: Participant = {
    peerId: 'p'.repeat(MAX_SYNC_PEER_ID_LENGTH),
    name: 'n'.repeat(MAX_SYNC_DISPLAY_NAME_LENGTH),
    isHost: true,
    role: 'Host',
  };

  it('accepts participants and queue items exactly at the string limits', () => {
    expect(
      isValidSyncMessage({
        type: 'PARTICIPANTS',
        participants: [LIMIT_PARTICIPANT],
        senderId: 's'.repeat(MAX_SYNC_PEER_ID_LENGTH),
      })
    ).toBe(true);
    expect(
      isValidSyncMessage({
        type: 'QUEUE_UPDATE',
        queue: [LIMIT_QUEUE_ITEM],
        currentId: 'c'.repeat(MAX_SYNC_QUEUE_ID_LENGTH),
        currentTime: 0,
        senderId: 's'.repeat(MAX_SYNC_PEER_ID_LENGTH),
      })
    ).toBe(true);
  });

  it.each([
    [
      'a participant name one character over the limit',
      {
        type: 'PARTICIPANTS',
        participants: [
          {
            ...LIMIT_PARTICIPANT,
            name: 'n'.repeat(MAX_SYNC_DISPLAY_NAME_LENGTH + 1),
          },
        ],
        senderId: 'host-1',
      },
    ],
    [
      'a participant peerId one character over the limit',
      {
        type: 'PARTICIPANTS',
        participants: [
          {
            ...LIMIT_PARTICIPANT,
            peerId: 'p'.repeat(MAX_SYNC_PEER_ID_LENGTH + 1),
          },
        ],
        senderId: 'host-1',
      },
    ],
    [
      'a queue item id one character over the limit',
      {
        type: 'QUEUE_UPDATE',
        queue: [
          { ...LIMIT_QUEUE_ITEM, id: 'q'.repeat(MAX_SYNC_QUEUE_ID_LENGTH + 1) },
        ],
        currentId: null,
        currentTime: 0,
        senderId: 'host-1',
      },
    ],
    [
      'a non-local videoId one character over the limit',
      {
        type: 'QUEUE_UPDATE',
        queue: [
          {
            ...LIMIT_QUEUE_ITEM,
            videoId: 'v'.repeat(MAX_SYNC_VIDEO_ID_LENGTH + 1),
          },
        ],
        currentId: null,
        currentTime: 0,
        senderId: 'host-1',
      },
    ],
    [
      'a queue item addedBy one character over the limit',
      {
        type: 'QUEUE_UPDATE',
        queue: [
          {
            ...LIMIT_QUEUE_ITEM,
            addedBy: 'a'.repeat(MAX_SYNC_ADDED_BY_LENGTH + 1),
          },
        ],
        currentId: null,
        currentTime: 0,
        senderId: 'host-1',
      },
    ],
    [
      'a SYNC_PING videoId over the limit',
      {
        type: 'SYNC_PING',
        currentTime: 0,
        isPlaying: true,
        videoId: 'v'.repeat(MAX_SYNC_VIDEO_ID_LENGTH + 1),
        senderId: 'host-1',
      },
    ],
    [
      'a CHAT_MESSAGE peerId over the limit',
      {
        type: 'CHAT_MESSAGE',
        peerId: 'p'.repeat(MAX_SYNC_PEER_ID_LENGTH + 1),
        name: 'Guest',
        text: 'hello',
        timestamp: 1,
        senderId: 'guest-1',
      },
    ],
    [
      'a senderId over the limit',
      {
        type: 'REQUEST_STATE',
        senderId: 's'.repeat(MAX_SYNC_PEER_ID_LENGTH + 1),
      },
    ],
    [
      'a targetPeerId over the limit',
      {
        type: 'ROLE_UPDATE',
        targetPeerId: 't'.repeat(MAX_SYNC_PEER_ID_LENGTH + 1),
        role: 'Viewer',
        senderId: 'host-1',
      },
    ],
    [
      'a relayedFrom over the limit',
      {
        type: 'PLAY',
        currentTime: 0,
        relayedFrom: 'r'.repeat(MAX_SYNC_PEER_ID_LENGTH + 1),
        senderId: 'host-1',
      },
    ],
    [
      'a currentId over the limit',
      {
        type: 'QUEUE_UPDATE',
        queue: [LIMIT_QUEUE_ITEM],
        currentId: 'c'.repeat(MAX_SYNC_QUEUE_ID_LENGTH + 1),
        currentTime: 0,
        senderId: 'host-1',
      },
    ],
    [
      'a STATE_SNAPSHOT videoId over the limit',
      {
        type: 'STATE_SNAPSHOT',
        platform: 'youtube',
        videoId: 'v'.repeat(MAX_SYNC_VIDEO_ID_LENGTH + 1),
        currentTime: 0,
        isPlaying: false,
        queue: [LIMIT_QUEUE_ITEM],
        currentId: null,
        senderId: 'host-1',
      },
    ],
    [
      'a NAME_UPDATE peerId over the limit',
      {
        type: 'NAME_UPDATE',
        peerId: 'p'.repeat(MAX_SYNC_PEER_ID_LENGTH + 1),
        name: 'Alice',
        senderId: 'peer-1',
      },
    ],
  ])('rejects %s', (_label, value) => {
    expect(isValidSyncMessage(value)).toBe(false);
  });
});
