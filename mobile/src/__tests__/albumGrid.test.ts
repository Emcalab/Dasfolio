import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { MobileAlbumItem } from '../../../packages/mobile-contracts/src/types.ts'
import {
  getAlbumCardMetrics,
  nextAlbumColumns,
  normalizeAlbumColumns,
  normalizeAlbumSort,
  sortMobileAlbums,
} from '../utils/albumGrid.ts'

const SAMPLE_ALBUMS: MobileAlbumItem[] = [
  {
    id: 1,
    name: '제주도 여행',
    description: '',
    media_count: 42,
    cover_media_id: 101,
    updated_at: '2026-05-01T10:00:00Z',
    latest_captured_at: '2024-08-15T12:00:00Z',
  },
  {
    id: 2,
    name: '가족 모임',
    description: '',
    media_count: 120,
    cover_media_id: 102,
    updated_at: '2026-04-01T10:00:00Z',
    latest_captured_at: '2026-10-01T09:00:00Z',
  },
  {
    id: 3,
    name: '부산 바다',
    description: '',
    media_count: 120,
    cover_media_id: 103,
    updated_at: '2026-06-10T10:00:00Z',
    latest_captured_at: null,
  },
]

describe('Mobile Album Sort & Grid Helpers', () => {
  it('sorts by updated_at descending with id tie-breaker', () => {
    const out = sortMobileAlbums(SAMPLE_ALBUMS, 'updated')
    assert.deepEqual(
      out.map((a) => a.id),
      [3, 1, 2],
    )
  })

  it('sorts by latest_captured_at descending with null dates last', () => {
    const out = sortMobileAlbums(SAMPLE_ALBUMS, 'captured')
    assert.deepEqual(
      out.map((a) => a.id),
      [2, 1, 3],
    )
  })

  it('sorts by Korean alphabetical name', () => {
    const out = sortMobileAlbums(SAMPLE_ALBUMS, 'name')
    assert.deepEqual(
      out.map((a) => a.name),
      ['가족 모임', '부산 바다', '제주도 여행'],
    )
  })

  it('sorts by media_count descending with Korean name tie-breaker', () => {
    const out = sortMobileAlbums(SAMPLE_ALBUMS, 'count')
    assert.deepEqual(
      out.map((a) => a.id),
      [2, 3, 1],
    )
  })

  it('normalizes invalid preferences safely and cycles 2 -> 3 -> 4 -> 2', () => {
    assert.equal(normalizeAlbumSort('captured'), 'captured')
    assert.equal(normalizeAlbumSort('invalid'), 'updated')
    assert.equal(normalizeAlbumColumns(3), 3)
    assert.equal(normalizeAlbumColumns(9), 2)
    assert.equal(nextAlbumColumns(2), 3)
    assert.equal(nextAlbumColumns(3), 4)
    assert.equal(nextAlbumColumns(4), 2)
  })

  it('computes non-overflowing card widths and hides inline delete at 4 columns', () => {
    for (const cols of [2, 3, 4] as const) {
      const m = getAlbumCardMetrics(cols, 390, 16)
      const totalRowWidth = m.cardWidth * cols + m.gap * (cols - 1)
      assert.ok(totalRowWidth <= 390 - 32, `cols=${cols} must fit inside container`)
      assert.equal(m.showInlineDelete, cols <= 3)
    }
  })
})
