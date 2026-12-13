/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import LocalFilePanel from './LocalFilePanel';
import { mediaTypeWarning, probeLocalMedia } from '../localFile';
import { transcodeAudio } from '../transcodeAudio';
import type { LocalMediaMeta } from '../types';

vi.mock('../localFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../localFile')>();
  return {
    ...actual,
    probeLocalMedia: vi.fn(),
    mediaTypeWarning: vi.fn(),
  };
});

const META: LocalMediaMeta = {
  fileName: 'clip.mp4',
  sizeBytes: 2048,
  durationSec: 65,
  mimeType: 'video/mp4',
};

vi.mock('../transcodeAudio', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../transcodeAudio')>();
  return {
    ...actual,
    transcodeAudio: vi.fn(),
  };
});

const probe = vi.mocked(probeLocalMedia);
const mediaWarning = vi.mocked(mediaTypeWarning);
const transcode = vi.mocked(transcodeAudio);

beforeEach(() => {
  probe.mockReset();
  probe.mockResolvedValue(META);
  mediaWarning.mockReset();
  mediaWarning.mockReturnValue(null);
  transcode.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LocalFilePanel', () => {
  it('renders the upload button (no expandable panel / no NO UPLOAD claim)', () => {
    render(<LocalFilePanel canQueue onAddFile={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'UPLOAD' })).toBeTruthy();
    expect(screen.queryByText(/NO UPLOAD/)).toBeNull();
    expect(screen.queryByText(/送信されることはありません/)).toBeNull();
    expect(screen.queryByRole('button', { name: '+ OPEN' })).toBeNull();
  });

  it('disables upload for a Viewer', () => {
    render(<LocalFilePanel canQueue={false} onAddFile={vi.fn()} />);
    expect(
      (screen.getByTestId('local-file-panel-input') as HTMLInputElement).disabled
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'UPLOAD' }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(screen.getByTestId('local-file-readonly').textContent).toContain(
      'VIEWER · QUEUE READ ONLY'
    );
  });

  it('probes the selected file and adds it immediately', async () => {
    const onAddFile = vi.fn();
    render(<LocalFilePanel canQueue onAddFile={onAddFile} />);

    const file = new File(['abcd'], 'clip.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByTestId('local-file-panel-input'), {
      target: { files: [file] },
    });

    await waitFor(() => {
      expect(onAddFile).toHaveBeenCalledWith(file, META);
    });
    expect(probe).toHaveBeenCalledWith(file);
  });

  it('shows a probe error and does not add', async () => {
    probe.mockRejectedValue(new Error('この形式は再生できません'));
    const onAddFile = vi.fn();
    render(<LocalFilePanel canQueue onAddFile={onAddFile} />);

    fireEvent.change(screen.getByTestId('local-file-panel-input'), {
      target: {
        files: [new File(['x'], 'broken.mkv', { type: '' })],
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/この形式は再生できません/)).toBeTruthy();
    });
    expect(onAddFile).not.toHaveBeenCalled();
  });

  it('lists supported formats and the Opus conversion note', () => {
    render(<LocalFilePanel canQueue onAddFile={vi.fn()} />);
    const hint = screen.getByTestId('local-file-format-hint').textContent ?? '';
    expect(hint).toContain('.mp4');
    expect(hint).toContain('.m4a');
    expect(hint).toContain('Opusに変換');
  });

  it('transcodes an m4a file to Opus before adding it', async () => {
    const opusFile = new File(['opus-bytes'], 'song.webm', { type: 'audio/webm;codecs=opus' });
    transcode.mockResolvedValue(opusFile);
    const opusMeta: LocalMediaMeta = {
      fileName: 'song.webm',
      sizeBytes: opusFile.size,
      durationSec: 180,
      mimeType: 'audio/webm;codecs=opus',
    };
    probe.mockResolvedValue(opusMeta);
    const onAddFile = vi.fn();
    render(<LocalFilePanel canQueue onAddFile={onAddFile} />);

    const file = new File(['m4a-bytes'], 'song.m4a', { type: 'audio/mp4' });
    fireEvent.change(screen.getByTestId('local-file-panel-input'), {
      target: { files: [file] },
    });

    await waitFor(() => {
      expect(onAddFile).toHaveBeenCalledWith(opusFile, opusMeta);
    });
    expect(transcode).toHaveBeenCalledWith(file);
    expect(probe).toHaveBeenCalledWith(opusFile);
    expect(screen.getByTestId('local-file-format-warning').textContent).toContain(
      'Opusに変換して追加しました'
    );
  });

  it('shows the canPlayType warning but still adds the file', async () => {
    mediaWarning.mockReturnValue(
      'この形式はブラウザで再生できない可能性があります。'
    );
    const onAddFile = vi.fn();
    render(<LocalFilePanel canQueue onAddFile={onAddFile} />);

    const file = new File(['abcd'], 'clip.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByTestId('local-file-panel-input'), {
      target: { files: [file] },
    });

    await waitFor(() => {
      expect(screen.getByTestId('local-file-format-warning')).toBeTruthy();
    });
    expect(mediaWarning).toHaveBeenCalledWith('video/mp4');
    expect(onAddFile).toHaveBeenCalledWith(file, META);
  });

  it('uses canUpload to keep guests read-only in PeerJS mode', () => {
    render(
      <LocalFilePanel canQueue canUpload={false} onAddFile={vi.fn()} />
    );
    expect(
      (screen.getByTestId('local-file-panel-input') as HTMLInputElement).disabled
    ).toBe(true);
    expect(screen.getByTestId('local-file-host-only').textContent).toContain(
      'ホストがファイルを追加し、全員に配布します'
    );
    expect(screen.queryByTestId('local-file-readonly')).toBeNull();
  });
});
