export interface EnterKeyEventLike {
  key: string;
  keyCode: number;
  nativeEvent: { isComposing: boolean };
}

/**
 * True when an Enter keydown is only confirming an IME composition and must
 * not trigger the surrounding action. Some browsers (notably Safari) report
 * the confirming Enter only through keyCode 229.
 */
export function isImeConfirmingEnter(e: EnterKeyEventLike): boolean {
  return (
    e.key === 'Enter' &&
    (e.nativeEvent.isComposing || e.keyCode === 229)
  );
}
