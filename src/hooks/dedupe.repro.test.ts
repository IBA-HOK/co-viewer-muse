/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { normalizeName, useRoomSync } from './useRoomSync';

function createHostHook() {
  const broadcast = vi.fn();
  const sendTo = vi.fn();
  const { result } = renderHook(() =>
    useRoomSync({
      isHost: true,
      myId: 'host-1',
      connected: true,
      myName: 'Host',
      broadcast,
      sendTo,
    })
  );
  return { result, broadcast, sendTo };
}

describe('participant dedupe — peerId and canonical name', () => {
  it('keeps a connected guest and gives a same-name newcomer a unique fallback', () => {
    const { result } = createHostHook();

    act(() => {
      result.current.onGuestJoined('peer-abc', 'Alice');
    });
    act(() => {
      result.current.onGuestJoined('peer-xyz', 'Alice');
    });

    expect(normalizeName(' Alice ')).toBe(normalizeName('alice'));
    expect(normalizeName('Ａｌｉｃｅ')).toBe(normalizeName('Alice'));

    const participants = result.current.participants;
    // The connected peer must stay in the roster; the newcomer gets a
    // non-conflicting display name instead of evicting them.
    expect(participants.length).toBe(3);
    const guests = participants.filter((p) => !p.isHost);
    expect(guests.length).toBe(2);
    expect(guests.find((p) => p.peerId === 'peer-abc')?.name).toBe('Alice');
    expect(guests.find((p) => p.peerId === 'peer-xyz')?.name).toBe('Alice (2)');
    const canonicalNames = guests.map((p) => normalizeName(p.name));
    expect(new Set(canonicalNames).size).toBe(canonicalNames.length);
  });

  it('does not let a newcomer displace or inherit from a connected Controller', () => {
    const { result } = createHostHook();

    act(() => {
      result.current.onGuestJoined('peer-abc', 'Alice');
      result.current.delegateController('peer-abc', 'Controller');
    });
    act(() => {
      result.current.onGuestJoined('peer-xyz', 'Alice');
    });

    const controller = result.current.participants.find(
      (p) => p.peerId === 'peer-abc'
    );
    const newcomer = result.current.participants.find(
      (p) => p.peerId === 'peer-xyz'
    );
    expect(controller?.role).toBe('Controller');
    expect(newcomer?.name).not.toBe('Alice');
    expect(newcomer?.role).toBe('Viewer');
  });

  it('restores Controller from memory after the Controller leaves', () => {
    const { result } = createHostHook();

    act(() => {
      result.current.onGuestJoined('peer-abc', 'Alice');
      result.current.delegateController('peer-abc', 'Controller');
    });
    act(() => {
      result.current.onGuestLeft('peer-abc');
    });
    act(() => {
      result.current.onGuestJoined('peer-c', 'Alice');
    });

    expect(
      result.current.participants.find((p) => p.peerId === 'peer-abc')
    ).toBeUndefined();
    expect(
      result.current.participants.find((p) => p.peerId === 'peer-c')?.role
    ).toBe('Controller');
  });

  it('peer.on connection double-fire idempotent', () => {
    const { result, broadcast } = createHostHook();

    // clear initial host seeding broadcasts
    broadcast.mockClear();

    // simulate peerjs 'connection' double-fire for same peerId
    act(() => {
      result.current.onGuestJoined('peer-abc', 'Alice');
    });
    act(() => {
      result.current.onGuestJoined('peer-abc', 'Alice');
    });

    const participants = result.current.participants;
    const aliceEntries = participants.filter((p) => p.peerId === 'peer-abc');
    // only one entry for that peerId
    expect(aliceEntries.length).toBe(1);
    // host + one guest = 2 total
    expect(participants.length).toBe(2);

    // double-fire should not broadcast twice
    const participantBroadcasts = broadcast.mock.calls.filter(
      (c) => (c[0] as { type: string })?.type === 'PARTICIPANTS'
    );
    expect(participantBroadcasts.length).toBe(1);
  });
});
