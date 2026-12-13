import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyTextToClipboard } from './clipboard';

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value,
  });
}

function setExecCommand(value: unknown) {
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    writable: true,
    value,
  });
}

describe('copyTextToClipboard', () => {
  beforeEach(() => {
    setClipboard(undefined);
    setExecCommand(undefined);
  });

  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
    if (originalExecCommandDescriptor) {
      Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor);
    } else {
      delete (document as { execCommand?: unknown }).execCommand;
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('prefers navigator.clipboard.writeText and does not use the fallback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const execCommand = vi.fn(() => true);
    setClipboard({ writeText });
    setExecCommand(execCommand);

    await expect(copyTextToClipboard('https://example.com/?room=abc')).resolves.toBe(true);

    expect(writeText).toHaveBeenCalledWith('https://example.com/?room=abc');
    expect(execCommand).not.toHaveBeenCalled();
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('falls back to execCommand when navigator.clipboard is undefined', async () => {
    const execCommand = vi.fn(() => true);
    setExecCommand(execCommand);

    await expect(copyTextToClipboard('http://192.168.0.10:8000/?room=abc')).resolves.toBe(true);

    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('returns false when the fallback copy is rejected', async () => {
    const execCommand = vi.fn(() => false);
    setExecCommand(execCommand);

    await expect(copyTextToClipboard('http://192.168.0.10:8000/?room=abc')).resolves.toBe(false);

    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('returns false instead of throwing when no copy mechanism is available', async () => {
    await expect(copyTextToClipboard('text')).resolves.toBe(false);
  });

  it('falls back when navigator.clipboard.writeText rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const execCommand = vi.fn(() => true);
    setClipboard({ writeText });
    setExecCommand(execCommand);

    await expect(copyTextToClipboard('text')).resolves.toBe(true);

    expect(writeText).toHaveBeenCalledWith('text');
    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  it('restores focus and selection after the fallback copy', async () => {
    const input = document.createElement('input');
    input.value = 'hello world';
    document.body.appendChild(input);
    input.focus();
    input.setSelectionRange(2, 5);
    setExecCommand(vi.fn(() => true));

    await copyTextToClipboard('invite');

    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(5);
  });
});
