import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildScrubberLayout,
  findRatioForDate,
  resolveBucketAtRatio,
} from '../utils/timelineScrubber.ts'

test('buildScrubberLayout computes proportional stops and non-overlapping year marks', () => {
  const layout = buildScrubberLayout([
    { year: 2026, month: 5, count: 100 },
    { year: 2026, month: 4, count: 50 },
    { year: 2025, month: 12, count: 200 },
    { year: 2024, month: 8, count: 10 },
    { year: 2024, month: null, count: 3 },
  ])
  assert.equal(layout.stops.length, 4)
  assert.equal(layout.totalBucketed, 360)
  assert.equal(layout.stops[0].startRatio, 0)
  assert.equal(layout.stops[layout.stops.length - 1].endRatio, 1)
  assert.deepEqual(layout.yearMarks.map((y) => y.year), [2026, 2025, 2024])
})

test('resolveBucketAtRatio clamps out-of-range ratios cleanly', () => {
  const { stops } = buildScrubberLayout([
    { year: 2025, month: 6, count: 10 },
    { year: 2024, month: 1, count: 10 },
  ])
  assert.equal(resolveBucketAtRatio(stops, -0.2)?.label, '2025년 6월')
  assert.equal(resolveBucketAtRatio(stops, 0.75)?.label, '2024년 1월')
  assert.equal(resolveBucketAtRatio(stops, 1.4)?.label, '2024년 1월')
})

test('findRatioForDate resolves exact month or falls back to year', () => {
  const { stops } = buildScrubberLayout([
    { year: 2025, month: 10, count: 20 },
    { year: 2024, month: 3, count: 20 },
  ])
  assert.equal(findRatioForDate(stops, '2024-03-19T12:00:00Z'), stops[1].midRatio)
  assert.equal(findRatioForDate(stops, '2024-07-01'), stops[1].midRatio)
  assert.equal(findRatioForDate(stops, null), null)
})
