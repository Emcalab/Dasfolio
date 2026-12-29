import React, { useMemo, useRef, useState } from 'react'
import {
  PanResponder,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native'
import * as Haptics from 'expo-haptics'
import type { MobileTimelineBucket } from '@contracts/types'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, TABULAR_NUMS } from '@/theme/tokens'
import {
  buildScrubberLayout,
  findRatioForDate,
  resolveBucketAtRatio,
  type ScrubberStop,
} from '@/utils/timelineScrubber'

interface TimelineDateScrubberProps {
  buckets: MobileTimelineBucket[]
  activeDate?: string | null
  onJump: (stop: ScrubberStop, isFirstStop: boolean) => void
}

export function TimelineDateScrubber({
  buckets,
  activeDate,
  onJump,
}: TimelineDateScrubberProps) {
  const { colors } = useTheme()
  const layout = useMemo(() => buildScrubberLayout(buckets), [buckets])
  const [trackHeight, setTrackHeight] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [dragRatio, setDragRatio] = useState<number | null>(null)

  const trackHeightRef = useRef(0)
  const trackTopRef = useRef(0)
  const trackViewRef = useRef<any>(null)
  const stopsRef = useRef<ScrubberStop[]>(layout.stops)
  const onJumpRef = useRef(onJump)
  const lastHapticKeyRef = useRef<string | null>(null)

  stopsRef.current = layout.stops
  onJumpRef.current = onJump

  const scrollRatio = useMemo(() => {
    if (!activeDate) return 0
    return findRatioForDate(layout.stops, activeDate) ?? 0
  }, [layout.stops, activeDate])

  const effectiveRatio = dragRatio !== null ? dragRatio : scrollRatio
  const activeStop = useMemo(
    () => resolveBucketAtRatio(layout.stops, effectiveRatio),
    [layout.stops, effectiveRatio],
  )

  const ratioFromPageY = (pageY: number): number => {
    const h = trackHeightRef.current
    if (h <= 0) return 0
    return Math.max(0, Math.min(1, (pageY - trackTopRef.current) / h))
  }

  const updateDragAtPageY = (pageY: number) => {
    const r = ratioFromPageY(pageY)
    setDragRatio(r)
    const stop = resolveBucketAtRatio(stopsRef.current, r)
    if (stop) {
      const key = `${stop.year}-${stop.month}`
      if (lastHapticKeyRef.current !== key) {
        lastHapticKeyRef.current = key
        void Haptics.selectionAsync().catch(() => {})
      }
    }
    return r
  }

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (evt) => {
        const pageY = evt.nativeEvent.pageY
        setDragging(true)
        lastHapticKeyRef.current = null
        trackViewRef.current?.measureInWindow((_x: number, y: number, _w: number, h: number) => {
          if (h > 0) {
            trackTopRef.current = y
            trackHeightRef.current = h
            setTrackHeight(h)
          }
          updateDragAtPageY(pageY)
        })
      },
      onPanResponderMove: (evt) => {
        updateDragAtPageY(evt.nativeEvent.pageY)
      },
      onPanResponderRelease: (evt) => {
        const r = ratioFromPageY(evt.nativeEvent.pageY)
        const stops = stopsRef.current
        const stop = resolveBucketAtRatio(stops, r)
        setDragging(false)
        setDragRatio(null)
        if (stop) {
          const isFirst =
            stops.length > 0 && stops[0].year === stop.year && stops[0].month === stop.month
          onJumpRef.current(stop, isFirst)
        }
      },
      onPanResponderTerminate: () => {
        setDragging(false)
        setDragRatio(null)
      },
    }),
  ).current

  if (layout.stops.length < 2) return null

  const handleLayout = (e: LayoutChangeEvent) => {
    const h = e.nativeEvent.layout.height
    trackHeightRef.current = h
    setTrackHeight(h)
    trackViewRef.current?.measureInWindow((_x: number, y: number, _w: number, measuredH: number) => {
      if (measuredH > 0) {
        trackTopRef.current = y
        trackHeightRef.current = measuredH
      }
    })
  }

  const thumbHeight = dragging ? 46 : 32
  const usableHeight = Math.max(0, trackHeight - thumbHeight)
  const thumbTop = usableHeight * effectiveRatio
  const bubbleTop = Math.max(4, Math.min(Math.max(4, trackHeight - 40), thumbTop + thumbHeight / 2 - 18))

  return (
    <View style={styles.overlay} pointerEvents="box-none">
      {/* Floating Year-Month pill while dragging */}
      {dragging && activeStop ? (
        <View
          pointerEvents="none"
          style={[
            styles.bubble,
            {
              top: bubbleTop,
              backgroundColor: colors.surfaceElevated,
              borderColor: colors.borderStrong,
            },
          ]}
        >
          <Text style={[styles.bubbleTitle, TABULAR_NUMS, { color: colors.text }]}>
            {activeStop.label}
          </Text>
          <Text style={[styles.bubbleCount, TABULAR_NUMS, { color: colors.textMuted }]}>
            {activeStop.count.toLocaleString()}장
          </Text>
        </View>
      ) : null}

      {/* Draggable right-edge rail */}
      <View
        ref={trackViewRef}
        onLayout={handleLayout}
        style={styles.railHitArea}
        {...panResponder.panHandlers}
      >
        <View
          pointerEvents="none"
          style={[
            styles.trackLine,
            { backgroundColor: dragging ? colors.borderStrong : colors.border },
          ]}
        />

        {/* Subtle year markers along rail */}
        {trackHeight > 0 &&
          layout.yearMarks.map((mark) => (
            <Text
              key={mark.year}
              pointerEvents="none"
              style={[
                styles.yearTick,
                TABULAR_NUMS,
                {
                  top: Math.max(0, Math.min(trackHeight - 14, mark.ratio * (trackHeight - 14))),
                  color: dragging ? colors.textSecondary : colors.textMuted,
                  opacity: dragging ? 0.95 : 0.65,
                },
              ]}
            >
              {String(mark.year).slice(-2)}
            </Text>
          ))}

        {/* Thumb */}
        <View
          pointerEvents="none"
          style={[
            styles.thumb,
            {
              top: thumbTop,
              height: thumbHeight,
              width: dragging ? 8 : 5,
              backgroundColor: dragging ? colors.accent : colors.textSecondary,
              opacity: dragging ? 1 : 0.65,
            },
          ]}
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    right: 0,
    top: 12,
    bottom: 20,
    left: 0,
    zIndex: 20,
  },
  railHitArea: {
    position: 'absolute',
    right: 0,
    top: 0,
    bottom: 0,
    width: 38,
    alignItems: 'flex-end',
  },
  trackLine: {
    position: 'absolute',
    right: 5,
    top: 4,
    bottom: 4,
    width: 2,
    borderRadius: 1,
    opacity: 0.45,
  },
  yearTick: {
    position: 'absolute',
    right: 13,
    fontSize: 9,
    fontWeight: '700',
  },
  thumb: {
    position: 'absolute',
    right: 2,
    borderRadius: RADII.pill,
  },
  bubble: {
    position: 'absolute',
    right: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: RADII.pill,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  bubbleTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  bubbleCount: {
    fontSize: 12,
    fontWeight: '600',
  },
})
