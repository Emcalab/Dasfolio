import { describe, expect, it } from 'vitest'
import { filterAlbumsByQuery } from './albumFilter'

const SAMPLE = [
  { id: 1, name: '여행 - 2010 가족여행' },
  { id: 2, name: '여행 - 2025 일본 오키나와' },
  { id: 3, name: '스냅 사진' },
  { id: 4, name: 'CPILS' },
]

describe('filterAlbumsByQuery', () => {
  it('filters by case-insensitive substring in plain mode', () => {
    const res = filterAlbumsByQuery(SAMPLE, 'cpils', false)
    expect(res.regexError).toBeNull()
    expect(res.items.map((a) => a.id)).toEqual([4])
  })

  it('filters by case-insensitive RegExp in regex mode', () => {
    const res = filterAlbumsByQuery(SAMPLE, '^여행.*(2010|오키나와)|^cpils$', true)
    expect(res.regexError).toBeNull()
    expect(res.items.map((a) => a.id)).toEqual([1, 2, 4])
  })

  it('handles invalid partial regex gracefully without throwing', () => {
    const res = filterAlbumsByQuery(SAMPLE, '(여행|가족', true)
    expect(res.items).toEqual([])
    expect(res.regexError).toBeTruthy()
  })
})
