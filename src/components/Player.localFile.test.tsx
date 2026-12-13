/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MutableRefObject } from 'react';
import { Player, type PlayerProps } from './Player';
import type {
  FileTransferStatus,
  LocalMediaMeta,
  LocalPlayerEvent,
  PlayerController,
} from '../types';
import type { LocalMatchResult } from '../localFile';

const META: LocalMediaMeta = {
  fileName: 'holiday.mp4',
  sizeBytes: 123456,
  durationSec: 90,
  mimeType: 'video/mp4',
};

function renderPlayer(overrides: Partial<PlayerProps> = {}) {
  const controllerRef = { current: null } as MutableRefObject<PlayerController | null>;
  const isRemoteSyncingRef = { current: false } as MutableRefObject<boolean>;
  const reportLocalEvent = vi.fn<(e: LocalPlayerEvent) => void>();
  const onSelectLocalFile = vi.fn();
  const onConfirmLocalFile = vi.fn();
  const onCancelLocalFile = vi.fn();
  const props: PlayerProps = {
    platform: 'local',
    videoId: 'local-abcdefgh',
    canControl: true,
    isHost: false,
    controllerRef,
    isRemoteSyncingRef,
    reportLocalEvent,
    localMeta: META,
    localFileUrl: null,
    localMatch: null,
    localPending: null,
    localError: null,
    onSelectLocalFile,
    onConfirmLocalFile,
    onCancelLocalFile,
    ...overrides,
  };
  const view = render(<Player {...props} />);
  return {
    ...view,
    props,
    controllerRef,
    onSelectLocalFile,
    onConfirmLocalFile,
    onCancelLocalFile,
  };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Player · local file', () => {
  it('shows the unselected prompt with the host metadata', () => {
    renderPlayer();
    expect(screen.getByTestId('local-file-unselected')).toBeTruthy();
    expect(screen.getByText('LOCAL FILE · 未選択')).toBeTruthy();
    expect(screen.getByText('holiday.mp4')).toBeTruthy();
    expect(screen.getByText(/121 KB/)).toBeTruthy();
    expect(screen.getByTestId('local-file-input')).toBeTruthy();
  });

  it('passes the selected File to onSelectLocalFile', () => {
    const { onSelectLocalFile } = renderPlayer();
    const file = new File(['abc'], 'holiday.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByTestId('local-file-input'), {
      target: { files: [file] },
    });
    expect(onSelectLocalFile).toHaveBeenCalledWith(file);
  });

  it('renders the video when a file is bound', () => {
    renderPlayer({ localFileUrl: 'blob:selected' });
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
    expect(screen.queryByTestId('local-file-unselected')).toBeNull();
  });

  it('reports END once for the host own file with an unknown duration', () => {
    const { props } = renderPlayer({
      isHost: true,
      localFileUrl: 'blob:host',
      localMatch: {
        status: 'exact',
        canBind: true,
        requiresConfirmation: false,
        suppressEnd: false,
        message: null,
      },
    });

    fireEvent.ended(screen.getByTestId('local-file-video'));

    expect(props.reportLocalEvent).toHaveBeenCalledTimes(1);
    expect(props.reportLocalEvent).toHaveBeenCalledWith({ kind: 'END' });
    expect(screen.queryByText('手元のファイルが終了しました（ルームは継続）')).toBeNull();
  });

  it('shows a duration-mismatch warning and confirms explicitly', () => {
    const match: LocalMatchResult = {
      status: 'duration-mismatch',
      canBind: true,
      requiresConfirmation: true,
      suppressEnd: true,
      message: '再生時間がホストと一致しません（ホスト 90.0s / 手元 60.0s）。',
    };
    const { onConfirmLocalFile, onCancelLocalFile } = renderPlayer({
      localPending: { meta: { ...META, durationSec: 60 }, match },
    });

    expect(screen.getByText(/再生時間がホストと一致しません/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'このファイルを使用' }));
    expect(onConfirmLocalFile).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '選び直す' }));
    expect(onCancelLocalFile).toHaveBeenCalledTimes(1);
  });

  it('shows a selection error with a reselect affordance', () => {
    renderPlayer({
      localError: 'サイズが一致しません。別のファイルを選択してください。',
    });
    expect(screen.getByText(/サイズが一致しません/)).toBeTruthy();
    expect(screen.getByTestId('local-file-input')).toBeTruthy();
  });

  it('lets a viewer select a local file before one is bound', () => {
    const { onSelectLocalFile } = renderPlayer({
      canControl: false,
      localFileUrl: null,
    });
    // The viewer shield must not cover the file picker while the item is
    // unselected, otherwise a Viewer can never join the playback.
    expect(screen.queryByTestId('viewer-input-shield')).toBeNull();
    const file = new File(['abc'], 'holiday.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByTestId('local-file-input'), {
      target: { files: [file] },
    });
    expect(onSelectLocalFile).toHaveBeenCalledWith(file);
  });

  it('keeps the viewer shield over a local video', () => {
    renderPlayer({ canControl: false, localFileUrl: 'blob:selected' });
    expect(screen.getByTestId('viewer-input-shield')).toBeTruthy();
  });

  it('does not show the shield for a controller', () => {
    renderPlayer({ canControl: true, localFileUrl: 'blob:selected' });
    expect(screen.queryByTestId('viewer-input-shield')).toBeNull();
  });

  it('plays local audio for the host in audio-only drive mode', () => {
    const item = {
      id: 'local:local-abcdefgh',
      platform: 'local' as const,
      videoId: 'local-abcdefgh',
      addedBy: 'Host',
      local: META,
    };
    renderPlayer({
      isHost: true,
      driveMode: true,
      audioOnly: true,
      localFileUrl: 'blob:selected',
      queue: [item],
      currentId: item.id,
      titles: { [item.id]: 'holiday.mp4' },
    });
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
    expect(screen.getByText('holiday.mp4')).toBeTruthy();
    expect(screen.getByText(/AUDIO ONLY/)).toBeTruthy();
  });

  it('shows the autoplay block over the AUDIO ONLY surface and retries on tap', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(
      Object.assign(new Error('blocked'), { name: 'NotAllowedError' })
    );
    const { controllerRef } = renderPlayer({
      isHost: true,
      driveMode: true,
      audioOnly: true,
      localFileUrl: 'blob:selected',
    });

    const video = screen.getByTestId('local-file-video') as HTMLVideoElement;
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      value: 4,
    });
    // Before the autoplay block the AUDIO ONLY surface is fully collapsed.
    expect(video.className).toContain('h-0');
    expect(video.parentElement?.className).toContain('h-0');

    act(() => controllerRef.current!.play());

    await waitFor(() => {
      expect(
        screen.getByText('ブラウザの自動再生がブロックされました')
      ).toBeTruthy();
    });
    const retry = screen.getByRole('button', { name: 'タップして再生' });
    // The video element stays hidden, but its panel opens for the notice.
    expect(video.className).toContain('h-0');
    expect(video.parentElement?.className).not.toContain('h-0');

    fireEvent.click(retry);
    await waitFor(() => {
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
    });

    // Once playback actually starts the notice clears and AUDIO ONLY collapses
    // the surface again.
    fireEvent.play(video);
    await waitFor(() => {
      expect(
        screen.queryByText('ブラウザの自動再生がブロックされました')
      ).toBeNull();
    });
    expect(video.parentElement?.className).toContain('h-0');
  });

  it('shows a decode error and reselect affordance in audio-only drive mode', () => {
    const { onSelectLocalFile } = renderPlayer({
      isHost: true,
      driveMode: true,
      audioOnly: true,
      localFileUrl: 'blob:selected',
    });

    const video = screen.getByTestId('local-file-video');
    // The video surface stays collapsed, but its panel must open for the error.
    expect(video.className).toContain('h-0');
    fireEvent.error(video);

    expect(screen.getByText(/ファイルを再生できませんでした/)).toBeTruthy();
    expect(screen.getByTestId('local-file-reselect')).toBeTruthy();
    expect(video.parentElement?.className).not.toContain('h-0');

    const file = new File(['abc'], 'other.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByTestId('local-file-reselect'), {
      target: { files: [file] },
    });
    expect(onSelectLocalFile).toHaveBeenCalledWith(file);
  });

  it('shows the host transfer wait state instead of a file picker', () => {
    renderPlayer({
      localTransferEnabled: true,
      localTransfer: { phase: 'offering', videoId: 'local-abcdefgh', meta: META },
    });
    expect(screen.getByText('ホストからの受信待ち')).toBeTruthy();
    expect(screen.queryByTestId('local-file-input')).toBeNull();
    expect(screen.getByTestId('local-file-phase').textContent).toContain('受信待ち');
  });

  it('shows transfer progress while receiving', () => {
    const status: FileTransferStatus = {
      phase: 'transferring',
      videoId: 'local-abcdefgh',
      meta: META,
      receivedBytes: 512,
      totalBytes: 1024,
    };
    renderPlayer({ localTransferEnabled: true, localTransfer: status });
    expect(screen.getByTestId('local-transfer-progress')).toBeTruthy();
    expect(screen.getByText(/50%/)).toBeTruthy();
    expect(screen.queryByTestId('local-file-input')).toBeNull();
  });

  it('offers a retry after a verification failure', () => {
    const onRetryLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'error',
      videoId: 'local-abcdefgh',
      meta: META,
      message: '照合できませんでした。',
      retryable: true,
      fallbackToManual: false,
    };
    renderPlayer({
      localTransferEnabled: true,
      localTransfer: status,
      onRetryLocalTransfer,
    });
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(onRetryLocalTransfer).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('local-file-input')).toBeNull();
  });

  it('uses dismiss for 閉じる on a terminal transfer, not cancel', () => {
    const onDismissLocalTransfer = vi.fn();
    const onCancelLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'error',
      videoId: 'local-abcdefgh',
      meta: META,
      message: '照合できませんでした。',
      retryable: true,
      fallbackToManual: false,
    };
    renderPlayer({
      localTransferEnabled: true,
      localTransfer: status,
      onDismissLocalTransfer,
      onCancelLocalTransfer,
    });
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(onDismissLocalTransfer).toHaveBeenCalledTimes(1);
    expect(onCancelLocalTransfer).not.toHaveBeenCalled();
  });

  it('keeps the in-flight キャンセル on cancel', () => {
    const onDismissLocalTransfer = vi.fn();
    const onCancelLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'transferring',
      videoId: 'local-abcdefgh',
      meta: META,
      receivedBytes: 512,
      totalBytes: 1024,
    };
    renderPlayer({
      localTransferEnabled: true,
      localTransfer: status,
      onDismissLocalTransfer,
      onCancelLocalTransfer,
    });
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    expect(onCancelLocalTransfer).toHaveBeenCalledTimes(1);
    expect(onDismissLocalTransfer).not.toHaveBeenCalled();
  });

  it('offers a retry over the preview when the full transfer fails', () => {
    const onRetryLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'error',
      videoId: 'local-abcdefgh',
      meta: META,
      message: '受信したファイルをホストのファイルと照合できませんでした。',
      retryable: true,
      fallbackToManual: false,
    };
    renderPlayer({
      localFileUrl: 'blob:preview',
      localTransferEnabled: true,
      localTransfer: status,
      onRetryLocalTransfer,
    });
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
    expect(screen.getByTestId('local-transfer-error')).toBeTruthy();
    expect(screen.getByText(/照合できませんでした/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(onRetryLocalTransfer).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('local-file-reselect')).toBeTruthy();
  });

  it('offers a retry over the preview when the transfer is cancelled', () => {
    const onRetryLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'cancelled',
      videoId: 'local-abcdefgh',
      meta: META,
      reason: '転送が中断されました。',
    };
    renderPlayer({
      localFileUrl: 'blob:preview',
      localTransferEnabled: true,
      localTransfer: status,
      onRetryLocalTransfer,
    });
    expect(screen.getByTestId('local-transfer-error')).toBeTruthy();
    expect(screen.getByText('受信をキャンセルしました')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(onRetryLocalTransfer).toHaveBeenCalledTimes(1);
  });

  it('dismisses a non-retryable transfer error over the preview without cancelling', () => {
    const onDismissLocalTransfer = vi.fn();
    const onCancelLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'error',
      videoId: 'local-abcdefgh',
      meta: META,
      message: 'ファイルが大きすぎるため自動受信できません。',
      retryable: false,
      fallbackToManual: true,
    };
    const { rerender, props } = renderPlayer({
      localFileUrl: 'blob:preview',
      localTransferEnabled: true,
      localTransfer: status,
      onDismissLocalTransfer,
      onCancelLocalTransfer,
    });
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
    expect(screen.getByTestId('local-transfer-error')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '再試行' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(onDismissLocalTransfer).toHaveBeenCalledTimes(1);
    expect(onCancelLocalTransfer).not.toHaveBeenCalled();

    rerender(<Player {...props} localTransfer={{ phase: 'idle' }} />);
    expect(screen.queryByTestId('local-transfer-error')).toBeNull();
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
  });

  it('hides the cancelled transfer overlay after dismiss returns it to idle', () => {
    const onDismissLocalTransfer = vi.fn();
    const onCancelLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'cancelled',
      videoId: 'local-abcdefgh',
      meta: META,
      reason: '転送が中断されました。',
    };
    const { rerender, props } = renderPlayer({
      localFileUrl: 'blob:preview',
      localTransferEnabled: true,
      localTransfer: status,
      onDismissLocalTransfer,
      onCancelLocalTransfer,
    });
    expect(screen.getByTestId('local-transfer-error')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(onDismissLocalTransfer).toHaveBeenCalledTimes(1);
    expect(onCancelLocalTransfer).not.toHaveBeenCalled();

    rerender(<Player {...props} localTransfer={{ phase: 'idle' }} />);
    expect(screen.queryByTestId('local-transfer-error')).toBeNull();
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
  });

  it('does not show the transfer error while streaming', () => {
    const status: FileTransferStatus = {
      phase: 'streaming',
      videoId: 'local-abcdefgh',
      meta: META,
      receivedBytes: 512,
      totalBytes: 1024,
    };
    renderPlayer({
      localFileUrl: 'blob:preview',
      localTransferEnabled: true,
      localTransfer: status,
    });
    expect(screen.getByTestId('local-streaming-badge')).toBeTruthy();
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
    expect(screen.queryByTestId('local-transfer-error')).toBeNull();
  });

  it('falls back to the manual picker for an oversized file', () => {
    const status: FileTransferStatus = {
      phase: 'error',
      videoId: 'local-abcdefgh',
      meta: META,
      message: 'ファイルが大きすぎるため自動受信できません。',
      retryable: false,
      fallbackToManual: true,
    };
    renderPlayer({
      localTransferEnabled: true,
      localTransfer: status,
    });
    expect(screen.getByTestId('local-file-input')).toBeTruthy();
    expect(screen.getByText(/大きすぎる/)).toBeTruthy();
  });

  it('offers both retry and the manual picker after a verification failure', () => {
    const onRetryLocalTransfer = vi.fn();
    const status: FileTransferStatus = {
      phase: 'error',
      videoId: 'local-abcdefgh',
      meta: META,
      message: '受信したファイルをホストのファイルと照合できませんでした。',
      retryable: true,
      fallbackToManual: true,
    };
    renderPlayer({
      localTransferEnabled: true,
      localTransfer: status,
      onRetryLocalTransfer,
    });
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(onRetryLocalTransfer).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('local-file-input')).toBeTruthy();
    expect(screen.getByText(/照合できませんでした/)).toBeTruthy();
  });

  it('shows a replacement duration warning over the bound video and confirms once', () => {
    const match: LocalMatchResult = {
      status: 'duration-mismatch',
      canBind: true,
      requiresConfirmation: true,
      suppressEnd: true,
      message: '再生時間がホストと一致しません（ホスト 90.0s / 手元 60.0s）。',
    };
    const { onConfirmLocalFile } = renderPlayer({
      localFileUrl: 'blob:selected',
      localPending: { meta: { ...META, durationSec: 60 }, match },
    });

    expect(screen.getByTestId('local-file-video')).toBeTruthy();
    expect(screen.getByTestId('local-file-status')).toBeTruthy();
    expect(screen.getByText(/再生時間がホストと一致しません/)).toBeTruthy();
    const confirm = screen.getByRole('button', { name: 'このファイルを使用' });
    fireEvent.click(confirm);
    expect(onConfirmLocalFile).toHaveBeenCalledTimes(1);
    // The bound file stays mounted until the parent binds the candidate.
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
  });

  it('cancels a replacement selection and keeps the bound video', () => {
    const match: LocalMatchResult = {
      status: 'duration-mismatch',
      canBind: true,
      requiresConfirmation: true,
      suppressEnd: true,
      message: '再生時間がホストと一致しません。',
    };
    const { onCancelLocalFile } = renderPlayer({
      localFileUrl: 'blob:selected',
      localPending: { meta: { ...META, durationSec: 60 }, match },
    });

    fireEvent.click(screen.getByRole('button', { name: '選び直す' }));
    expect(onCancelLocalFile).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('local-file-video')).toBeTruthy();
  });

  it('shows a selection error over the bound video and allows reselecting', () => {
    const { onSelectLocalFile } = renderPlayer({
      localFileUrl: 'blob:selected',
      localError: 'サイズが一致しません。別のファイルを選択してください。',
    });

    expect(screen.getByTestId('local-file-video')).toBeTruthy();
    expect(screen.getByTestId('local-file-status')).toBeTruthy();
    expect(screen.getByText(/サイズが一致しません/)).toBeTruthy();
    const file = new File(['abc'], 'other.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByTestId('local-file-reselect'), {
      target: { files: [file] },
    });
    expect(onSelectLocalFile).toHaveBeenCalledWith(file);
  });

  it('does not mount a local video for a drive-mode guest', () => {
    const item = {
      id: 'local:local-abcdefgh',
      platform: 'local' as const,
      videoId: 'local-abcdefgh',
      addedBy: 'Host',
      local: META,
    };
    renderPlayer({
      isHost: false,
      driveMode: true,
      audioOnly: true,
      localFileUrl: 'blob:selected',
      queue: [item],
      currentId: item.id,
      titles: { [item.id]: 'holiday.mp4' },
    });
    expect(screen.queryByTestId('local-file-video')).toBeNull();
    expect(screen.getByText(/DRIVE · AUDIO SYNC/)).toBeTruthy();
    expect(screen.getByText('holiday.mp4')).toBeTruthy();
  });
});
