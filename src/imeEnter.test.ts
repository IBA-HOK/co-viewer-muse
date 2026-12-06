import { describe, expect, it } from 'vitest';
import { isImeConfirmingEnter, type EnterKeyEventLike } from './imeEnter';

function enterEvent(overrides: Partial<EnterKeyEventLike> = {}): EnterKeyEventLike {
  return {
    key: 'Enter',
    keyCode: 13,
    nativeEvent: { isComposing: false },
    ...overrides,
  };
}

describe('isImeConfirmingEnter', () => {
  it('treats an Enter with isComposing as IME confirmation', () => {
    expect(
      isImeConfirmingEnter(
        enterEvent({ nativeEvent: { isComposing: true } })
      )
    ).toBe(true);
  });

  it('treats an Enter reported as keyCode 229 as IME confirmation', () => {
    expect(isImeConfirmingEnter(enterEvent({ keyCode: 229 }))).toBe(true);
  });

  it('does not treat a normal Enter as IME confirmation', () => {
    expect(isImeConfirmingEnter(enterEvent())).toBe(false);
  });

  it('does not treat another key as IME confirmation', () => {
    expect(isImeConfirmingEnter(enterEvent({ key: 'a' }))).toBe(false);
  });
});
