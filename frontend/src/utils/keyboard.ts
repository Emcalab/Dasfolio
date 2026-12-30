import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/**
 * Returns true when a keydown event is part of an IME composition commit
 * (e.g. macOS Korean IME firing Enter twice: once with isComposing/keyCode 229,
 * then immediately again to submit).
 */
export function isImeComposing(e: ReactKeyboardEvent | KeyboardEvent): boolean {
  const native = 'nativeEvent' in e ? e.nativeEvent : e
  return Boolean(native.isComposing || (native as KeyboardEvent).keyCode === 229)
}
