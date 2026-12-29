import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

import {
  DEMO_ORIGIN,
  buildDemoImageSource,
  handleDemoRequest,
  isDemoOrigin,
} from '../demo/demoServer.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))

describe('Demo Mode Server Contracts', () => {
  it('recognizes demo origin and returns valid Base64 JPEG image sources', () => {
    assert.equal(isDemoOrigin(DEMO_ORIGIN), true)
    assert.equal(isDemoOrigin('https://example.ts.net'), false)
    assert.equal(isDemoOrigin(null), false)
    const src = buildDemoImageSource('thumb', 101)
    assert.ok(src.uri.startsWith('data:image/jpeg;base64,'))
    const fallback = buildDemoImageSource('preview', 9999)
    assert.ok(fallback.uri.startsWith('data:image/jpeg;base64,'))
  })

  it('serves /media/:id detail and /media/:id/similar as an array', () => {
    const detail = handleDemoRequest('/media/101') as { id: number; filename: string; albums: unknown[] }
    assert.equal(detail.id, 101)
    assert.equal(detail.filename, 'IMG_1001.DNG')
    assert.ok(Array.isArray(detail.albums))

    const similar = handleDemoRequest('/media/101/similar')
    assert.ok(Array.isArray(similar), '/media/:id/similar must return an array, not { items: [] }')
  })

  it('handles /search/semantic using body.q and body.filters', () => {
    const res = handleDemoRequest('/search/semantic', {
      method: 'POST',
      body: JSON.stringify({ q: '서울', filters: { favorite: true } }),
    }) as { items: Array<{ id: number; place_display: string }>; total: number }
    assert.ok(res.items.length >= 1)
    assert.equal(res.items[0].id, 101)
  })

  it('aligns /status, /audit/summary, /faces/reid/status, and /session scopes with shared contracts', () => {
    const status = handleDemoRequest('/status') as {
      catalog_epoch: number
      indexer: { state: string; processed: number; total: number }
      ai: { state: string; scene_ready: boolean; face_ready: boolean }
      storages_online: number
      storages_total: number
    }
    assert.equal(status.indexer.state, 'idle')
    assert.equal(status.ai.state, 'idle')
    assert.equal(status.ai.scene_ready, true)
    assert.equal(status.storages_online, 1)
    assert.equal(status.storages_total, 1)

    const audit = handleDemoRequest('/audit/summary') as {
      summary: { total_indexed: number; missing_thumbs: number; duplicate_files: number }
    }
    assert.ok(audit.summary.total_indexed >= 6)
    assert.equal(audit.summary.missing_thumbs, 0)
    assert.equal(audit.summary.duplicate_files, 0)

    const reid = handleDemoRequest('/faces/reid/status') as { state: string; revision: number }
    assert.equal(reid.state, 'idle')
    assert.equal(typeof reid.revision, 'number')

    const session = handleDemoRequest('/session') as { scopes: string[]; preset: string }
    assert.equal(session.preset, 'owner')
    assert.ok(session.scopes.includes('people:review'))
    assert.ok(session.scopes.includes('ai:search'))
    assert.ok(session.scopes.includes('audit:read'))
  })
})

describe('Mobile Client & Session Safety Guards', () => {
  it('routes getMediaDetail through demoServer and handles TOKEN_EXPIRED revocation', () => {
    const clientSrc = readFileSync(resolve(__dirname, '../api/client.ts'), 'utf8')
    assert.match(clientSrc, /getMediaDetail:\s*async[\s\S]*?if \(isDemoOrigin\(_origin\)\)/)
    assert.match(clientSrc, /TOKEN_EXPIRED/)
  })

  it('never persists demo-token to SecureStore and clears stale demo sessions on hydrate', () => {
    const storeSrc = readFileSync(resolve(__dirname, '../store/sessionStore.ts'), 'utf8')
    assert.match(storeSrc, /if \(!creds \|\| isDemoOrigin\(creds\.meta\.origin\)\)/)
    assert.match(storeSrc, /isDemoMode \|\| isDemoOrigin\(meta\.origin\)/)
    assert.match(storeSrc, /people:review/)
  })
})
