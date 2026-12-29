import type { MobileTimelineBucket } from '@contracts/types'

export interface ScrubberStop {
  year: number
  month: number
  count: number
  startRatio: number
  endRatio: number
  midRatio: number
  label: string
}

export interface YearMark {
  year: number
  ratio: number
}

export interface ScrubberLayout {
  stops: ScrubberStop[]
  yearMarks: YearMark[]
  totalBucketed: number
}

export function formatYearMonth(year: number, month: number): string {
  return `${year}년 ${month}월`
}

export function buildScrubberLayout(buckets: MobileTimelineBucket[]): ScrubberLayout {
  const valid = buckets.filter(
    (b): b is { year: number; month: number; count: number } =>
      b.month != null && b.month >= 1 && b.month <= 12 && b.count > 0,
  )
  if (valid.length === 0) {
    return { stops: [], yearMarks: [], totalBucketed: 0 }
  }

  const totalBucketed = valid.reduce((sum, b) => sum + b.count, 0)
  const uniformWeight = 1 / valid.length
  const stops: ScrubberStop[] = []
  let acc = 0

  for (let i = 0; i < valid.length; i++) {
    const b = valid[i]
    const propWeight = totalBucketed > 0 ? b.count / totalBucketed : uniformWeight
    const span = 0.65 * propWeight + 0.35 * uniformWeight
    const startRatio = acc
    const endRatio = i === valid.length - 1 ? 1 : Math.min(1, acc + span)
    const midRatio = (startRatio + endRatio) / 2
    stops.push({
      year: b.year,
      month: b.month,
      count: b.count,
      startRatio,
      endRatio,
      midRatio,
      label: formatYearMonth(b.year, b.month),
    })
    acc = endRatio
  }

  const yearMarks: YearMark[] = []
  const seenYears = new Set<number>()
  let lastRatio = -1
  for (const s of stops) {
    if (seenYears.has(s.year)) continue
    seenYears.add(s.year)
    if (lastRatio < 0 || s.startRatio - lastRatio >= 0.08) {
      yearMarks.push({ year: s.year, ratio: s.startRatio })
      lastRatio = s.startRatio
    }
  }

  return { stops, yearMarks, totalBucketed }
}

export function resolveBucketAtRatio(stops: ScrubberStop[], ratio: number): ScrubberStop | null {
  if (stops.length === 0) return null
  const clamped = Math.max(0, Math.min(1, ratio))
  for (const s of stops) {
    if (clamped >= s.startRatio && clamped <= s.endRatio) {
      return s
    }
  }
  return stops[stops.length - 1]
}

export function findRatioForDate(stops: ScrubberStop[], dateStr: string | null | undefined): number | null {
  if (!dateStr || stops.length === 0) return null
  const m = /^(\d{4})-(\d{2})/.exec(dateStr.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const exact = stops.find((s) => s.year === year && s.month === month)
  if (exact) return exact.midRatio
  const sameYear = stops.find((s) => s.year === year)
  return sameYear ? sameYear.midRatio : null
}
