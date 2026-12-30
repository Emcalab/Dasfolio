import { describe, expect, it } from 'vitest'
import { compareKoreanNames } from './koSort'

describe('compareKoreanNames', () => {
  it('sorts Korean ㄱㄴㄷ -> English ABC -> Numbers (natural) -> Symbols consistently', () => {
    const input = ['2026 제주', 'Charlie', '하늘', '2025 교토', 'Alice', '가람', '2025 교토 2', '2025 교토 10', '나영']
    const sorted = [...input].sort(compareKoreanNames)
    expect(sorted).toEqual([
      '가람',
      '나영',
      '하늘',
      'Alice',
      'Charlie',
      '2025 교토',
      '2025 교토 2',
      '2025 교토 10',
      '2026 제주',
    ])
  })

  it('normalizes macOS NFD decomposed Hangul into the Korean-first group', () => {
    const nfdKorean = '유럽'.normalize('NFD')
    const sorted = ['Apple', '2025', nfdKorean].sort(compareKoreanNames)
    expect(sorted[0]).toBe(nfdKorean)
  })
})
