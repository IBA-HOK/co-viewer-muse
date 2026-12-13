import { useRef, useState } from 'react';
import { mediaTypeWarning, probeLocalMedia } from '../localFile';
import {
  isAudioLikeFile,
  needsAudioTranscode,
  transcodeAudio,
} from '../transcodeAudio';
import type { LocalMediaMeta } from '../types';

interface LocalFilePanelProps {
  /** Queue permission (host / controller / drive mode). */
  canQueue: boolean;
  /**
   * Whether this participant may upload. Only the host uploads, and only on
   * a transport with a binary side channel: the file is then distributed to
   * every guest in the background.
   */
  canUpload?: boolean;
  /** Why uploading is unavailable (e.g. MQTT has no distribution channel). */
  uploadDisabledReason?: string;
  /** Called after the picked file has been probed. */
  onAddFile: (file: File, meta: LocalMediaMeta) => void;
}

/**
 * The former "expand panel" button is now the upload button: no panel
 * expansion and no false "no upload" claim. The supported-format hint and the
 * `canPlayType` warning are kept because #79 requires them next to the picker.
 */
export default function LocalFilePanel({
  canQueue,
  canUpload,
  uploadDisabledReason,
  onAddFile,
}: LocalFilePanelProps) {
  const uploadEnabled = canUpload ?? canQueue;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('読み取り中…');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const handleSelect = async (picked: File | null) => {
    if (!picked || !uploadEnabled) return;
    setBusy(true);
    setBusyLabel('読み取り中…');
    setError(null);
    setWarning(null);
    try {
      let fileToAdd = picked;
      let probed: LocalMediaMeta | null = null;
      let converted = false;
      if (needsAudioTranscode(picked)) {
        // .m4a/AAC and friends often cannot be played by the media element
        // even when Web Audio can decode them. Convert to Opus locally first
        // so the host, the transfer, and every guest get a playable file.
        setBusyLabel('Opusに変換中…');
        fileToAdd = await transcodeAudio(picked);
        converted = true;
      } else {
        try {
          probed = await probeLocalMedia(picked);
        } catch (probeErr) {
          if (!isAudioLikeFile(picked)) throw probeErr;
          // The media element refused it, but Web Audio may still decode
          // it; fall back to a local Opus conversion before giving up.
          setBusyLabel('Opusに変換中…');
          fileToAdd = await transcodeAudio(picked);
          converted = true;
        }
      }
      probed ??= await probeLocalMedia(fileToAdd);
      if (converted) {
        setWarning('再生できない形式のため、Opusに変換して追加しました。');
      } else {
        // `canPlayType` is only a hint; the decoder is the final judge. Show
        // the warning but still queue the file so the player can report a
        // real error.
        setWarning(mediaTypeWarning(probed.mimeType));
      }
      onAddFile(fileToAdd, probed);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'このファイルを読み込めませんでした'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="nothing-panel flex flex-wrap items-center justify-between gap-2 p-3">
      <div className="flex items-center gap-2">
        <h3 className="nothing-title text-sm tracking-[0.12em] text-[var(--nothing-text)]">
          LOCAL FILE
        </h3>
        {busy && (
          <span className="nothing-mono text-[10px] tracking-widest text-[var(--nothing-text-dim)]">
            {busyLabel}
          </span>
        )}
      </div>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={!uploadEnabled || busy}
        data-testid="local-file-panel-upload"
        className="nothing-mono border border-[var(--nothing-border)] bg-black px-3 py-1 text-[11px] tracking-widest text-[var(--nothing-text-dim)] hover:border-[var(--nothing-border-strong)] hover:text-[var(--nothing-text)] disabled:cursor-not-allowed disabled:opacity-40"
      >
        UPLOAD
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="video/*,audio/*"
        disabled={!uploadEnabled || busy}
        data-testid="local-file-panel-input"
        className="sr-only"
        onChange={(e) => {
          void handleSelect(e.target.files?.[0] ?? null);
          e.currentTarget.value = '';
        }}
      />
      {!canQueue && (
        <p
          className="nothing-mono w-full text-[10px] tracking-widest text-[var(--nothing-text-dim)]"
          data-testid="local-file-readonly"
        >
          VIEWER · QUEUE READ ONLY
        </p>
      )}
      {canQueue && !uploadEnabled && (
        <p
          className="nothing-mono w-full text-[10px] tracking-widest text-[var(--nothing-text-dim)]"
          data-testid="local-file-host-only"
        >
          {uploadDisabledReason ??
            'このルームではホストがファイルを追加し、全員に配布します。'}
        </p>
      )}
      {error && (
        <p className="nothing-mono w-full border border-[var(--nothing-red)]/30 bg-[var(--nothing-red-dim)] px-2 py-1 text-xs text-[var(--nothing-red)]">
          ⚠ {error}
        </p>
      )}
      {warning && !error && (
        <p
          className="nothing-mono w-full border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300"
          data-testid="local-file-format-warning"
        >
          ⚠ {warning}
        </p>
      )}
      <p
        className="nothing-mono w-full text-[10px] leading-relaxed text-[var(--nothing-text-dim)]"
        data-testid="local-file-format-hint"
      >
        対応の目安: .mp4 / .m4v / .webm / .ogv / .mp3 / .m4a / .aac / .wav / .ogg /
        .flac。.m4a / .aac など再生できない音声形式は、この端末でOpusに変換してから追加します。
      </p>
    </div>
  );
}
