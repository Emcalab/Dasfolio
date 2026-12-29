import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'

// Auto-recover once when a freshly built bundle replaces stale lazy chunk hashes
window.addEventListener('vite:preloadError', (event) => {
  try {
    const key = 'dasfolio_chunk_reload_at'
    const last = Number(sessionStorage.getItem(key) || '0')
    if (Date.now() - last > 10_000) {
      sessionStorage.setItem(key, String(Date.now()))
      event.preventDefault()
      window.location.reload()
    }
  } catch {
    // fallback to LazyErrorBoundary
  }
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
