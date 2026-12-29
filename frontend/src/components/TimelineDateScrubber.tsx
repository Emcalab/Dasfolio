import React, { useCallback, useMemo, useRef, useState } from 'react'
import {
  buildScrubberLayout,
  findRatioForDate,
  resolveBucketAtRatio,
  type ScrubberStop,
  type TimelineBucket,
} from '../utils/timelineScrubber'

interface TimelineDateScrubberProps {
  buckets: TimelineBucket[]
  activeDateKey?: string | null
  onJump: (stop: ScrubberStop, isFirstStop: boolean) => void
}

export const TimelineDateScrubber: React.FC<TimelineDateScrubberProps> = ({
  buckets,
  activeDateKey,
  onJump,
}) => {
  const layout = useMemo(() => buildScrubberLayout(buckets), [buckets])
  const railRef = useRef<HTMLDivElement | null>(null)
  const [dragging, setDragging] = useState(false)
  const [hovering, setHovering] = useState(false)
  const [pointerRatio, setPointerRatio] = useState<number | null>(null)

  const scrollRatio = useMemo(() => {
    if (!activeDateKey) return 0
    return findRatioForDate(layout.stops, activeDateKey) ?? 0
  }, [layout.stops, activeDateKey])

  const effectiveRatio = pointerRatio !== null ? pointerRatio : scrollRatio
  const activeStop = useMemo(
    () => resolveBucketAtRatio(layout.stops, effectiveRatio),
    [layout.stops, effectiveRatio],
  )

  const ratioFromClientY = useCallback((clientY: number): number => {
    const el = railRef.current
    if (!el) return 0
    const rect = el.getBoundingClientRect()
    if (rect.height <= 0) return 0
    return Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
  }, [])

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      const r = ratioFromClientY(e.clientY)
      setDragging(true)
      setPointerRatio(r)
    },
    [ratioFromClientY],
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const r = ratioFromClientY(e.clientY)
      if (dragging || hovering) {
        setPointerRatio(r)
      }
    },
    [dragging, hovering, ratioFromClientY],
  )

  const finishDrag = useCallback(
    (clientY: number, commit: boolean) => {
      const r = ratioFromClientY(clientY)
      const stop = resolveBucketAtRatio(layout.stops, r)
      setDragging(false)
      if (!hovering) setPointerRatio(null)
      if (commit && stop) {
        const isFirst =
          layout.stops.length > 0 &&
          layout.stops[0].year === stop.year &&
          layout.stops[0].month === stop.month
        onJump(stop, isFirst)
      }
    },
    [ratioFromClientY, layout.stops, hovering, onJump],
  )

  if (layout.stops.length < 2) return null

  const thumbPercent = Math.max(0, Math.min(100, effectiveRatio * 100))

  return (
    <div
      className="fixed right-2.5 top-28 bottom-16 z-30 w-14 flex justify-end select-none touch-none"
      aria-label="연도·월 타임라인 스크러버"
    >
      <div
        ref={railRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishDrag(e.clientY, true)}
        onPointerCancel={(e) => finishDrag(e.clientY, false)}
        onPointerEnter={(e) => {
          setHovering(true)
          setPointerRatio(ratioFromClientY(e.clientY))
        }}
        onPointerLeave={() => {
          setHovering(false)
          if (!dragging) setPointerRatio(null)
        }}
        className="relative w-12 h-full cursor-ns-resize group"
      >
        {/* Subtle vertical track */}
        <div
          className={`absolute right-1.5 top-0 bottom-0 w-[3px] rounded-full transition-colors ${
            dragging || hovering ? 'bg-white/20' : 'bg-white/[0.07]'
          }`}
        />

        {/* Year tick labels */}
        {layout.yearMarks.map((mark) => (
          <div
            key={mark.year}
            style={{ top: `${mark.ratio * 100}%` }}
            className="absolute right-3.5 -translate-y-1/2 pointer-events-none flex items-center gap-1"
          >
            <span
              className={`text-[10px] font-medium tabular-nums transition-opacity ${
                dragging || hovering
                  ? 'text-[#EBEBF5]/85 opacity-100'
                  : 'text-[#8E8E93]/70 opacity-75'
              }`}
            >
              {mark.year}
            </span>
            <span className="w-1.5 h-[1px] bg-white/30" />
          </div>
        ))}

        {/* Active thumb handle */}
        <div
          style={{ top: `${thumbPercent}%` }}
          className={`absolute right-[3px] -translate-y-1/2 rounded-full transition-all pointer-events-none ${
            dragging
              ? 'w-2 h-9 bg-[#0A84FF] shadow-[0_0_12px_rgba(10,132,255,0.75)]'
              : hovering
                ? 'w-2 h-8 bg-[#0A84FF]/90'
                : 'w-1.5 h-6 bg-white/45'
          }`}
        />

        {/* Floating Year-Month bubble when hovering or dragging */}
        {(dragging || hovering) && activeStop && (
          <div
            style={{ top: `${thumbPercent}%` }}
            className="absolute right-14 -translate-y-1/2 pointer-events-none whitespace-nowrap rounded-xl bg-[#1C1C22]/95 border border-white/15 px-3 py-1.5 shadow-2xl backdrop-blur-md flex items-center gap-2"
          >
            <span className="text-[13px] font-semibold text-white tabular-nums">
              {activeStop.label}
            </span>
            <span className="text-[11px] text-[#98989D] tabular-nums">
              {activeStop.count.toLocaleString()}장
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
