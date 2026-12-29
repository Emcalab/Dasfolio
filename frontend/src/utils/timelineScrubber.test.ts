import { describe, expect, it } from 'vitest'
import {
  buildJumpCursor,
  buildScrubberLayout,
  extractYearMonthFromDate,
  findRatioForDate,
  resolveBucketAtRatio,
} from './timelineScrubber'

describe('timelineScrubber', () => {
  it('builds proportional non-overlapping layout and year marks', () => {
    const layout = buildScrubberLayout([
      { year: 2026, month: 5, count: 100 },
      { year: 2026, month: 4, count: 50 },
      { year: 2025, month: 12, count: 200 },
      { year: 2024, month: 8, count: 10 },
      { year: 2024, month: null, count: 5 }, // ignored
    ])
    expect(layout.stops).toHaveLength(4)
    expect(layout.totalBucketed).toBe(360)
    expect(layout.stops[0].startRatio).toBe(0)
    expect(layout.stops[layout.stops.length - 1].endRatio).toBe(1)
    expect(layout.yearMarks.map((y) => y.year)).toEqual([2026, 2025, 2024])
  })

  it('resolves ratios across boundaries cleanly', () => {
    const { stops } = buildScrubberLayout([
      { year: 2025, month: 6, count: 10 },
      { year: 2024, month: 1, count: 10 },
    ])
    expect(resolveBucketAtRatio(stops, -0.5)?.label).toBe('2025년 6월')
    expect(resolveBucketAtRatio(stops, 0)?.label).toBe('2025년 6월')
    expect(resolveBucketAtRatio(stops, 0.75)?.label).toBe('2024년 1월')
    expect(resolveBucketAtRatio(stops, 1.5)?.label).toBe('2024년 1월')
  })

  it('extracts year-month and finds matching ratio for dates', () => {
    const { stops } = buildScrubberLayout([
      { year: 2025, month: 10, count: 20 },
      { year: 2024, month: 3, count: 20 },
    ])
    expect(extractYearMonthFromDate('2024-03-19T14:22:00Z')).toEqual({ year: 2024, month: 3 })
    expect(extractYearMonthFromDate('날짜 없음')).toBeNull()
    const r = findRatioForDate(stops, '2024-03-19')
    expect(r).toBeCloseTo(stops[1].midRatio, 4)
  })

  it('builds exact keyset jump cursor for newest (with Dec rollover) and oldest', () => {
    expect(buildJumpCursor(2024, 8, 'newest')).toEqual({ captured_at: '2024-09-01', id: 0 })
    expect(buildJumpCursor(2024, 12, 'newest')).toEqual({ captured_at: '2025-01-01', id: 0 })
    expect(buildJumpCursor(2024, 8, 'oldest')).toEqual({ captured_at: '2024-08-01', id: 0 })
    expect(buildJumpCursor(2024, 1, 'oldest')).toEqual({ captured_at: '2024-01-01', id: 0 })
  })
})
