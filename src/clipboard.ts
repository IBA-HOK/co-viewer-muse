interface SavedInputSelection {
  start: number | null;
  end: number | null;
  direction: 'forward' | 'backward' | 'none' | null;
}

/**
 * Copies text with the async Clipboard API when it is available (secure
 * contexts), then falls back to a hidden textarea + execCommand('copy') for
 * plain HTTP LAN environments.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path below.
  }
  return copyWithExecCommand(text);
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }

  const activeElement = document.activeElement as HTMLElement | null;
  const savedSelection = window.getSelection();
  const savedRanges: Range[] = [];
  if (savedSelection) {
    for (let i = 0; i < savedSelection.rangeCount; i += 1) {
      savedRanges.push(savedSelection.getRangeAt(i).cloneRange());
    }
  }
  const savedInputSelection = getInputSelection(activeElement);

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);

  let copied = false;
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    restoreInputSelection(activeElement, savedInputSelection);
    if (savedSelection) {
      try {
        savedSelection.removeAllRanges();
        for (const range of savedRanges) savedSelection.addRange(range);
      } catch {
        // The original selection may reference nodes that no longer exist.
      }
    }
    if (activeElement?.isConnected && typeof activeElement.focus === 'function') {
      activeElement.focus({ preventScroll: true });
    }
  }

  return copied;
}

function getInputSelection(element: HTMLElement | null): SavedInputSelection | null {
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    return {
      start: element.selectionStart,
      end: element.selectionEnd,
      direction: element.selectionDirection,
    };
  }
  return null;
}

function restoreInputSelection(
  element: HTMLElement | null,
  selection: SavedInputSelection | null
): void {
  if (!selection || !(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
    return;
  }
  if (!element.isConnected) return;
  try {
    element.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined);
  } catch {
    // Some input types (e.g. number/email) do not support selection ranges.
  }
}
