import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

afterEach(() => {
  cleanup()
})

// Polyfill scrollIntoView for jsdom log viewer tests
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}
