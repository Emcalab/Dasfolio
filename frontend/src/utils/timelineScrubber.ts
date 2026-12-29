export interface TimelineBucket {
  year: number
  month: number | null
  count: number
}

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

/**
 * Build a balanced vertical layout (0..1) for month buckets.
 * Uses a 65% count-proportional + 35% uniform blend so huge months feel
 * naturally wider without crushing smaller months to 0px.
 */
export function buildScrubberLayout(buckets: TimelineBucket[]): ScrubberLayout {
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

  // Build non-overlapping year tick labels (first stop of each year, >= 0.055 apart)
  const yearMarks: YearMark[] = []
  const seenYears = new Set<number>()
  let lastRatio = -1
  for (const s of stops) {
    if (seenYears.has(s.year)) continue
    seenYears.add(s.year)
    if (lastRatio < 0 || s.startRatio - lastRatio >= 0.055) {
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

export function extractYearMonthFromDate(dateStr: string | null | undefined): { year: number; month: number } | null {
  if (!dateStr) return null
  const m = /^(\d{4})-(\d{2})/.exec(dateStr.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return null
  return { year, month }
}

export function findRatioForDate(stops: ScrubberStop[], dateStr: string | null | undefined): number | null {
  if (stops.length === 0) return null
  const ym = extractYearMonthFromDate(dateStr)
  if (!ym) return null
  const exact = stops.find((s) => s.year === ym.year && s.month === ym.month)
  if (exact) return exact.midRatio
  const sameYear = stops.find((s) => s.year === ym.year)
  return sameYear ? sameYear.midRatio : null
}

/**
 * Compute the exact keyset cursor for `/api/media` that starts right at (year, month)
 * in the active sort direction while allowing continuous infinite scroll afterward.
 */
export function buildJumpCursor(
  year: number,
  month: number,
  sort: 'newest' | 'oldest' = 'newest',
): { captured_at: string; id: number } {
  const pad2 = (n: number) => String(n).padStart(2, '0')
  if (sort === 'oldest') {
    return { captured_at: `${String(year).padStart(4, '0')}-${pad2(month)}-01`, id: 0 }
  }
  const nextYear = month >= 12 ? year + 1 : year
  const nextMonth = month >= 12 ? 1 : month + 1
  return { captured_at: `${String(nextYear).padStart(4, '0')}-${pad2(nextMonth)}-01`, id: 0 }
}
