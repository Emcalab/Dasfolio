import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'
import { useEvent } from 'expo'
import { StatusBar } from 'expo-status-bar'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { Image } from 'expo-image'
import { useVideoPlayer, VideoView } from 'expo-video'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as FileSystem from 'expo-file-system/legacy'
import * as MediaLibrary from 'expo-media-library/legacy'
import * as Sharing from 'expo-sharing'
import * as Haptics from 'expo-haptics'
import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudCheck,
  CloudOff,
  Download,
  Flag,
  Heart,
  Info,
  MapPin,
  Maximize,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Share2,
  Star,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react-native'
import { formatBytes, type MobileWorkspaceMode } from '@contracts/types'
import {
  buildMediaImageSource,
  buildVideoStreamSource,
  getApiOrigin,
  getAuthHeaders,
  mobileApi,
} from '@/api/client'
import { isDemoOrigin } from '@/demo/demoServer'
import { useBackupBadgeStore } from '@/store/backupBadgeStore'
import { useBackupStore } from '@/store/backupStore'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, SPACING, TABULAR_NUMS } from '@/theme/tokens'

const PAGER_GAP = 16
const SPRING_SETTLE = {
  damping: 28,
  stiffness: 320,
  mass: 0.85,
  overshootClamping: true,
} as const

const ROTATABLE_PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.webp'])
const ROTATABLE_VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v'])

function isRotatableOriginalItem(
  item: { media_type?: string; ext?: string; filename?: string } | null | undefined,
): boolean {
  if (!item) return false
  const rawExt = (item.ext || '').toLowerCase()
  const ext = rawExt || (item.filename ? `.${item.filename.split('.').pop()?.toLowerCase() || ''}` : '')
  if (item.media_type === 'photo') return ROTATABLE_PHOTO_EXTS.has(ext)
  if (item.media_type === 'video') return ROTATABLE_VIDEO_EXTS.has(ext)
  return false
}

function clock(seconds: number) {
  const t = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0')
}

const NeighborImageSlot = memo(function NeighborImageSlot({
  mediaId,
  updatedAt,
  isVideo,
  width,
  height,
  offsetX,
  workspace = 'shared',
  roleId,
}: {
  mediaId: number
  updatedAt?: string
  isVideo?: boolean
  width: number
  height: number
  offsetX: number
  workspace?: MobileWorkspaceMode
  roleId?: string | null
}) {
  const thumbSource = useMemo(
    () => buildMediaImageSource('thumb', mediaId, updatedAt, workspace, roleId),
    [mediaId, updatedAt, workspace, roleId],
  )
  const previewSource = useMemo(
    () => buildMediaImageSource('preview', mediaId, updatedAt, workspace, roleId),
    [mediaId, updatedAt, workspace, roleId],
  )
  return (
    <View
      pointerEvents="none"
      style={[styles.slotContainer, { width, height, transform: [{ translateX: offsetX }] }]}
    >
      <Image
        source={previewSource}
        placeholder={thumbSource}
        placeholderContentFit="contain"
        style={styles.fullMedia}
        contentFit="contain"
        transition={0}
      />
      {isVideo ? (
        <View style={styles.videoPosterBadge}>
          <Play color="#FFFFFF" size={26} fill="#FFFFFF" />
        </View>
      ) : null}
    </View>
  )
})

function VideoLightboxPlayer({ mediaId, updatedAt, visible, pausedByGesture, workspace = 'shared' }: {
  mediaId: number
  updatedAt?: string
  visible: boolean
  pausedByGesture: boolean
  workspace?: MobileWorkspaceMode
}) {
  if (isDemoOrigin(getApiOrigin())) {
    return (
      <View style={[styles.fullMedia, { alignItems: 'center', justifyContent: 'center' }]}>
        <Image
          source={buildMediaImageSource('preview', mediaId, updatedAt, workspace)}
          style={styles.fullMedia}
          contentFit="contain"
        />
        <View
          style={{
            position: 'absolute',
            bottom: 110,
            paddingHorizontal: 14,
            paddingVertical: 8,
            borderRadius: 999,
            backgroundColor: 'rgba(0,0,0,0.72)',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <Play color="#FFFFFF" size={14} fill="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
            데모 모드 샘플 동영상 · Mac 서버 연결 시 재생
          </Text>
        </View>
      </View>
    )
  }
  return (
    <LiveVideoLightboxPlayer
      mediaId={mediaId}
      updatedAt={updatedAt}
      visible={visible}
      pausedByGesture={pausedByGesture}
      workspace={workspace}
    />
  )
}

function LiveVideoLightboxPlayer({ mediaId, updatedAt, visible, pausedByGesture, workspace = 'shared' }: {
  mediaId: number
  updatedAt?: string
  visible: boolean
  pausedByGesture: boolean
  workspace?: MobileWorkspaceMode
}) {
  const source = useMemo(() => buildVideoStreamSource(mediaId, workspace, updatedAt), [mediaId, workspace, updatedAt])
  const view = React.useRef<VideoView>(null)
  const trackWidth = React.useRef(0)
  const insets = useSafeAreaInsets()
  const player = useVideoPlayer(source, (p) => {
    p.timeUpdateEventInterval = 0.5
  })
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: player.playing })
  const tick = useEvent(player, 'timeUpdate')
  const state = useEvent(player, 'statusChange')
  const current = tick?.currentTime ?? 0
  const duration = player.duration
  const fraction = duration > 0 ? Math.min(1, Math.max(0, current / duration)) : 0

  useEffect(() => {
    if (pausedByGesture && player.playing) {
      player.pause()
    }
  }, [pausedByGesture, player])

  useEffect(() => {
    return () => {
      try {
        player.pause()
      } catch {
        // player already released
      }
    }
  }, [player])

  const seekBlockPan = useMemo(() => Gesture.Pan().activeOffsetX([-4, 4]), [])

  return (
    <View style={styles.fullMedia}>
      <VideoView ref={view} player={player} style={styles.fullMedia} nativeControls={false} contentFit="contain" />
      {visible && (
        <GestureDetector gesture={seekBlockPan}>
          <View style={[styles.playback, { bottom: insets.bottom + 60, left: insets.left + 12, right: insets.right + 12 }]}>
            <Pressable hitSlop={8} accessibilityLabel={isPlaying ? '일시정지' : '재생'}
              onPress={() => {
                if (player.playing) player.pause()
                else {
                  if (duration > 0 && player.currentTime >= duration - 0.05) player.replay()
                  else player.play()
                }
              }}>
              {isPlaying ? <Pause color="#fff" size={22} /> : <Play color="#fff" size={22} />}
            </Pressable>
            {state?.status === 'loading' && <ActivityIndicator color="#fff" />}
            {state?.status === 'error' ? <Text style={styles.time}>재생 오류</Text> : (
              <Text style={styles.time}>{clock(current)} / {clock(duration)}</Text>
            )}
            <Pressable accessibilityLabel="재생 위치" style={styles.track}
              onLayout={(e) => { trackWidth.current = e.nativeEvent.layout.width }}
              onPress={(e) => {
                if (duration > 0 && trackWidth.current > 0) {
                  player.currentTime = duration * Math.max(0, Math.min(1, e.nativeEvent.locationX / trackWidth.current))
                }
              }}>
              <View pointerEvents="none" style={styles.rail}>
                <View style={{ width: `${fraction * 100}%`, height: 4, backgroundColor: '#fff' }} />
              </View>
            </Pressable>
            <Pressable accessibilityLabel="기본 동영상 플레이어 전체화면" hitSlop={8}
              onPress={() => void view.current?.enterFullscreen()}>
              <Maximize color="#fff" size={19} />
            </Pressable>
          </View>
        </GestureDetector>
      )}
    </View>
  )
}

export default function MediaViewerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const initialId = Number(id)
  const router = useRouter()
  const queryClient = useQueryClient()
  const { colors } = useTheme()
  const { width, height } = useWindowDimensions()

  const insets = useSafeAreaInsets()
  const [menus, setMenus] = useState(true)
  const toggleMenus = useCallback(() => setMenus((v) => !v), [])
  const viewerIds = useViewerStore((s) => s.ids)
  const viewerMetaById = useViewerStore((s) => s.metaById)
  const workspace = useViewerStore((s) => s.workspace)
  const meta = useSessionStore((s) => s.meta)
  const roleId = meta?.roleId ?? null
  const workspaceScope = `${workspace}:${roleId || 'owner'}`
  const hasScope = useSessionStore((s) => s.hasScope)
  const canCurateIn = useSessionStore((s) => s.canCurateIn)
  const [pausedByGesture, setPausedByGesture] = useState(false)

  const [currentId, setCurrentId] = useState<number>(initialId)
  const [infoOpen, setInfoOpen] = useState(false)
  const [showFaceBoxes, setShowFaceBoxes] = useState(false)
  const [newTag, setNewTag] = useState('')
  const [downloading, setDownloading] = useState(false)

  const canCurate = canCurateIn(workspace)
  const canStreamVideo = hasScope('video:stream')

  const detailQuery = useQuery({
    queryKey: ['mobile-media-detail', workspaceScope, currentId],
    queryFn: () => mobileApi.getMediaDetail(currentId, workspace),
    enabled: Number.isFinite(currentId) && currentId > 0,
  })

  const detailItem = detailQuery.data?.item
  // Strict sync guard: never let edits/downloads target a stale photo during rapid swiping
  const item = detailItem && detailItem.id === currentId ? detailItem : undefined
  const [rotating, setRotating] = useState(false)
  const rotatingRef = useRef(false)
  const currentIdRef = useRef(currentId)
  currentIdRef.current = currentId
  const etag = item ? (detailQuery.data?.etag ?? null) : null
  const isOwner = useSessionStore((s) => s.meta?.preset === 'owner')
  const canWriteOriginals = useSessionStore(
    (s) =>
      workspace === 'shared' &&
      !s.meta?.debugImpersonating &&
      s.meta?.preset === 'owner' &&
      (s.meta?.scopes ?? []).includes('metadata:write'),
  )
  const showBackupBadge = useBackupStore((s) => s.prefs.showBackedUpBadge)
  const backupPermission = useBackupStore((s) => s.permission)
  const resolveDetailBadge = useBackupStore((s) => s.resolveDetailBadge)
  const badgeRevision = useBackupBadgeStore((s) => s.revision)
  const itemBackupBadge = useBackupBadgeStore((s) => (item ? s.detailBadgesByMediaId[item.id] : undefined))

  useEffect(() => {
    if (isOwner && showBackupBadge && item) {
      void resolveDetailBadge(item)
    }
  }, [isOwner, showBackupBadge, item, badgeRevision, resolveDetailBadge])

  const [anchor, setAnchor] = useState(initialId)
  const stackQuery = useQuery({
    queryKey: ['mobile-photo-stack', workspaceScope, anchor],
    queryFn: () => mobileApi.getPhotoStack(anchor, workspace),
    enabled: item?.id === anchor && item.media_type !== 'video',
    staleTime: 60_000,
    retry: false,
  })
  const stack = stackQuery.data ?? []
  const currentIdx = viewerIds.indexOf(anchor)
  const hasPrev = currentIdx > 0
  const hasNext = currentIdx >= 0 && currentIdx < viewerIds.length - 1
  const prevId = hasPrev ? viewerIds[currentIdx - 1] : null
  const nextId = hasNext ? viewerIds[currentIdx + 1] : null
  const slotStep = width + PAGER_GAP

  // Prefetch adjacent photo metadata so left/right swipes feel instantaneous
  useEffect(() => {
    if (currentIdx < 0) return
    const neighbors = [viewerIds[currentIdx - 1], viewerIds[currentIdx + 1]].filter(
      (nid): nid is number => typeof nid === 'number' && nid > 0,
    )
    for (const nid of neighbors) {
      void queryClient.prefetchQuery({
        queryKey: ['mobile-media-detail', workspaceScope, nid],
        queryFn: () => mobileApi.getMediaDetail(nid, workspace),
        staleTime: 60_000,
      })
    }
  }, [currentIdx, viewerIds, queryClient])

  // 3-slot horizontal pager + focal-point zoom + pull-down dismiss shared values
  const pagerX = useSharedValue(0)
  const scale = useSharedValue(1)
  const savedScale = useSharedValue(1)
  const dismissScale = useSharedValue(1)
  const backdropOpacity = useSharedValue(1)
  const chromeOpacity = useSharedValue(1)
  const zoomX = useSharedValue(0)
  const zoomY = useSharedValue(0)
  const dismissX = useSharedValue(0)
  const dismissY = useSharedValue(0)
  const savedX = useSharedValue(0)
  const savedY = useSharedValue(0)
  const dragAxis = useSharedValue(0) // 0: none, 1: horizontal pager, 2: vertical pull-down dismiss
  const navGeneration = useSharedValue(0)
  const dismissedRef = useRef(false)
  const hasPrevSV = useSharedValue(hasPrev)
  const hasNextSV = useSharedValue(hasNext)
  const isVideoSV = useSharedValue(false)

  const currentMeta = viewerMetaById[currentId]
  const isActiveVideo = Boolean(
    (item?.media_type === 'video' || (!item && currentMeta?.media_type === 'video')) &&
    canStreamVideo &&
    (item ? item.is_online : currentMeta?.is_online === true),
  )

  useEffect(() => {
    hasPrevSV.value = hasPrev
    hasNextSV.value = hasNext
    isVideoSV.value = isActiveVideo
  }, [hasPrev, hasNext, isActiveVideo, hasPrevSV, hasNextSV, isVideoSV])

  const resetZoomImmediate = useCallback(() => {
    cancelAnimation(scale)
    cancelAnimation(zoomX)
    cancelAnimation(zoomY)
    scale.value = 1
    savedScale.value = 1
    zoomX.value = 0
    zoomY.value = 0
    savedX.value = 0
    savedY.value = 0
  }, [scale, savedScale, zoomX, zoomY, savedX, savedY])

  // Reset pagerX atomically on the exact commit that swaps anchor -> zero flash!
  useLayoutEffect(() => {
    cancelAnimation(pagerX)
    pagerX.value = 0
    dismissX.value = 0
    dismissY.value = 0
    dismissScale.value = 1
    backdropOpacity.value = 1
    chromeOpacity.value = 1
    dragAxis.value = 0
    resetZoomImmediate()
    setPausedByGesture(false)
  }, [anchor, pagerX, dismissX, dismissY, dismissScale, backdropOpacity, chromeOpacity, dragAxis, resetZoomImmediate])

  const dismissViewer = useCallback(() => {
    if (dismissedRef.current) return
    dismissedRef.current = true
    router.back()
  }, [router])

  const markGestureSwipeStart = useCallback(() => {
    setPausedByGesture(true)
  }, [])

  const markGestureSwipeCancel = useCallback(() => {
    setPausedByGesture(false)
  }, [])

  const commitNavigation = useCallback(
    (delta: -1 | 1) => {
      const idx = viewerIds.indexOf(anchor)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= viewerIds.length) {
        pagerX.value = withSpring(0, SPRING_SETTLE)
        setPausedByGesture(false)
        return
      }
      void Haptics.selectionAsync()
      setAnchor(viewerIds[nextIdx])
      setCurrentId(viewerIds[nextIdx])
    },
    [viewerIds, anchor, pagerX],
  )

  const navigateRelative = useCallback(
    (delta: -1 | 1) => {
      const idx = viewerIds.indexOf(anchor)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= viewerIds.length) return
      const nextGen = navGeneration.value + 1
      navGeneration.value = nextGen
      setPausedByGesture(true)
      pagerX.value = withSpring(-delta * slotStep, SPRING_SETTLE, (finished) => {
        if (finished && navGeneration.value === nextGen) {
          scheduleOnRN(commitNavigation, delta)
        }
      })
    },
    [viewerIds, anchor, navGeneration, pagerX, slotStep, commitNavigation],
  )

  const pinchGesture = Gesture.Pinch()
    .onUpdate((e) => {
      if (isVideoSV.value || dragAxis.value !== 0) return
      const next = Math.max(1, Math.min(5, savedScale.value * e.scale))
      scale.value = next
    })
    .onEnd(() => {
      if (isVideoSV.value) return
      savedScale.value = scale.value
      if (scale.value <= 1.05) {
        scale.value = withSpring(1, SPRING_SETTLE)
        savedScale.value = 1
        zoomX.value = withSpring(0, SPRING_SETTLE)
        zoomY.value = withSpring(0, SPRING_SETTLE)
        savedX.value = 0
        savedY.value = 0
      } else {
        const maxPanX = ((scale.value - 1) * width) / 2
        const maxPanY = ((scale.value - 1) * height) / 2
        const cx = Math.max(-maxPanX, Math.min(maxPanX, zoomX.value))
        const cy = Math.max(-maxPanY, Math.min(maxPanY, zoomY.value))
        zoomX.value = withSpring(cx, SPRING_SETTLE)
        zoomY.value = withSpring(cy, SPRING_SETTLE)
        savedX.value = cx
        savedY.value = cy
      }
    })

  const panGesture = Gesture.Pan()
    .minDistance(8)
    .onStart(() => {
      cancelAnimation(pagerX)
      navGeneration.value += 1
      dragAxis.value = 0
    })
    .onUpdate((e) => {
      if (scale.value > 1.02) {
        const maxPanX = ((scale.value - 1) * width) / 2
        const maxPanY = ((scale.value - 1) * height) / 2
        zoomX.value = Math.max(-maxPanX, Math.min(maxPanX, savedX.value + e.translationX))
        zoomY.value = Math.max(-maxPanY, Math.min(maxPanY, savedY.value + e.translationY))
        return
      }

      const dx = e.translationX
      const dy = e.translationY
      if (dragAxis.value === 0) {
        if (Math.abs(dy) > 10 && dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15) {
          dragAxis.value = 2
          if (isVideoSV.value) scheduleOnRN(markGestureSwipeStart)
        } else if (Math.abs(dx) > 10) {
          dragAxis.value = 1
          if (isVideoSV.value) scheduleOnRN(markGestureSwipeStart)
        } else {
          return
        }
      }

      if (dragAxis.value === 2) {
        // Pull-down to dismiss: smooth scale + transparent backdrop reveal
        const clampedDy = Math.max(0, dy)
        dismissY.value = clampedDy
        dismissX.value = dx * 0.35
        dismissScale.value = Math.max(0.78, 1 - clampedDy / 1000)
        backdropOpacity.value = Math.max(0.05, 1 - clampedDy / 380)
        chromeOpacity.value = Math.max(0, 1 - clampedDy / 180)
      } else {
        // 3-slot horizontal pager with asymptotic rubber-band at edges
        const atEdge = (dx > 0 && !hasPrevSV.value) || (dx < 0 && !hasNextSV.value)
        if (atEdge) {
          const dampened = (dx / (1 + Math.abs(dx) / Math.max(1, width * 0.7))) * 0.45
          pagerX.value = dampened
        } else {
          pagerX.value = dx
        }
      }
    })
    .onEnd((e) => {
      if (scale.value > 1.02) {
        savedX.value = zoomX.value
        savedY.value = zoomY.value
        return
      }

      if (dragAxis.value === 2) {
        const shouldDismiss = e.translationY > 105 || e.velocityY > 620
        if (shouldDismiss) {
          chromeOpacity.value = withTiming(0, { duration: 120 })
          backdropOpacity.value = withTiming(0, { duration: 160 })
          dismissY.value = withTiming(height * 0.85, { duration: 180 }, (finished) => {
            if (finished) scheduleOnRN(dismissViewer)
          })
        } else {
          dismissX.value = withSpring(0, SPRING_SETTLE)
          dismissY.value = withSpring(0, SPRING_SETTLE)
          dismissScale.value = withSpring(1, SPRING_SETTLE)
          backdropOpacity.value = withTiming(1, { duration: 180 })
          chromeOpacity.value = withTiming(1, { duration: 180 })
          if (isVideoSV.value) scheduleOnRN(markGestureSwipeCancel)
        }
        dragAxis.value = 0
        return
      }

      if (dragAxis.value === 1) {
        const gen = navGeneration.value
        const projected = e.translationX + e.velocityX * 0.14
        const threshold = width * 0.25
        const goNext = projected < -threshold && hasNextSV.value
        const goPrev = projected > threshold && hasPrevSV.value
        if (goNext) {
          pagerX.value = withSpring(
            -slotStep,
            { ...SPRING_SETTLE, velocity: e.velocityX },
            (finished) => {
              if (finished && navGeneration.value === gen) scheduleOnRN(commitNavigation, 1)
            },
          )
        } else if (goPrev) {
          pagerX.value = withSpring(
            slotStep,
            { ...SPRING_SETTLE, velocity: e.velocityX },
            (finished) => {
              if (finished && navGeneration.value === gen) scheduleOnRN(commitNavigation, -1)
            },
          )
        } else {
          pagerX.value = withSpring(0, { ...SPRING_SETTLE, velocity: e.velocityX })
          if (isVideoSV.value) scheduleOnRN(markGestureSwipeCancel)
        }
      } else if (pagerX.value !== 0) {
        pagerX.value = withSpring(0, SPRING_SETTLE)
      }
      dragAxis.value = 0
    })
    .onFinalize((_e, success) => {
      if (!success && scale.value <= 1.02) {
        if (dragAxis.value === 2) {
          dismissX.value = withSpring(0, SPRING_SETTLE)
          dismissY.value = withSpring(0, SPRING_SETTLE)
          dismissScale.value = withSpring(1, SPRING_SETTLE)
          backdropOpacity.value = withTiming(1, { duration: 180 })
          chromeOpacity.value = withTiming(1, { duration: 180 })
        } else if (pagerX.value !== 0) {
          pagerX.value = withSpring(0, SPRING_SETTLE)
        }
        if (isVideoSV.value) scheduleOnRN(markGestureSwipeCancel)
        dragAxis.value = 0
      }
    })

  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd((e) => {
      if (isVideoSV.value) return
      if (scale.value > 1.2) {
        scale.value = withSpring(1, SPRING_SETTLE)
        savedScale.value = 1
        zoomX.value = withSpring(0, SPRING_SETTLE)
        zoomY.value = withSpring(0, SPRING_SETTLE)
        savedX.value = 0
        savedY.value = 0
      } else {
        const targetScale = 2.5
        const maxPanX = ((targetScale - 1) * width) / 2
        const maxPanY = ((targetScale - 1) * height) / 2
        const focalX = Math.max(-maxPanX, Math.min(maxPanX, (width / 2 - e.x) * (targetScale - 1)))
        const focalY = Math.max(-maxPanY, Math.min(maxPanY, (height / 2 - e.y) * (targetScale - 1)))
        scale.value = withSpring(targetScale, SPRING_SETTLE)
        savedScale.value = targetScale
        zoomX.value = withSpring(focalX, SPRING_SETTLE)
        zoomY.value = withSpring(focalY, SPRING_SETTLE)
        savedX.value = focalX
        savedY.value = focalY
      }
    })

  const singleTap = Gesture.Tap().maxDistance(10).onEnd((_event, success) => {
    if (success) scheduleOnRN(toggleMenus)
  })
  const composedGesture = Gesture.Simultaneous(Gesture.Exclusive(doubleTap, singleTap), pinchGesture, panGesture)

  const pagerTrackStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: pagerX.value + dismissX.value },
      { translateY: dismissY.value },
      { scale: dismissScale.value },
    ],
  }))

  const activeZoomStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: zoomX.value },
      { translateY: zoomY.value },
      { scale: scale.value },
    ],
  }))

  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }))

  const chromeAnimatedStyle = useAnimatedStyle(() => ({
    opacity: chromeOpacity.value,
  }))

  async function patchCurrent(patch: {
    favorite?: boolean
    rating?: number
    pick_flag?: 'none' | 'pick' | 'reject'
  }) {
    if (!item || !canCurate) return
    void Haptics.selectionAsync()
    try {
      await mobileApi.patchMedia(item.id, patch, etag, workspace)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-timeline'] }),
      ])
    } catch (e) {
      Alert.alert('수정 실패', e instanceof Error ? e.message : '다른 기기에서 먼저 수정되었습니다.')
    }
  }

  async function handleRotate(degrees: 90 | -90) {
    if (!item || !canWriteOriginals || !canCurate || rotatingRef.current) return
    if (!item.is_online) {
      Alert.alert('회전 불가', 'DAS가 온라인 연결 상태일 때만 원본을 회전할 수 있습니다.')
      return
    }
    if (!isRotatableOriginalItem(item)) {
      Alert.alert(
        '지원하지 않는 형식',
        '원본 무손실 회전은 JPEG·WebP 사진과 MP4·MOV 동영상을 지원합니다.',
      )
      return
    }
    const targetId = item.id
    rotatingRef.current = true
    setRotating(true)
    void Haptics.selectionAsync()
    try {
      await mobileApi.rotateMedia(targetId, degrees, workspace)
      if (currentIdRef.current === targetId) {
        resetZoomImmediate()
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', workspaceScope, targetId] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-photo-stack', workspaceScope] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-timeline'] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-albums'] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-dashboard'] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-people'] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-faces'] }),
      ])
    } catch (e) {
      Alert.alert('회전 실패', e instanceof Error ? e.message : '원본 회전에 실패했습니다.')
    } finally {
      rotatingRef.current = false
      setRotating(false)
    }
  }

  async function handleAddTag() {
    if (!item || !newTag.trim() || !canCurate) return
    try {
      await mobileApi.batchMedia({ media_ids: [item.id], add_tags: [newTag.trim()] }, workspace)
      setNewTag('')
      await queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] })
    } catch (e) {
      Alert.alert('태그 추가 실패', e instanceof Error ? e.message : '요청 실패')
    }
  }

  async function handleRemoveTag(tagId: number) {
    if (!item || !canCurate) return
    try {
      await mobileApi.batchMedia({ media_ids: [item.id], remove_tag_ids: [tagId] }, workspace)
      await queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] })
    } catch {
      // ignore
    }
  }

  async function handleRemoveFromAlbum(albumId: number) {
    if (!item || !canCurate) return
    try {
      await mobileApi.removeFromAlbum(albumId, item.id, workspace)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-albums'] }),
      ])
    } catch {
      // ignore
    }
  }

  async function handleDismissAILocation() {
    if (!item || !canCurate) return
    try {
      await mobileApi.dismissAILocation(item.id, workspace)
      await queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] })
      Alert.alert('삭제 완료', '추정 위치 정보를 제거했습니다.')
    } catch (e) {
      Alert.alert('삭제 실패', e instanceof Error ? e.message : '요청 실패')
    }
  }

  async function downloadPreviewToCache(): Promise<string | null> {
    if (!item) return null
    const src = buildMediaImageSource('preview', item.id, item.updated_at, workspace, roleId)
    const wsTag = `${workspace}_${roleId || 'owner'}`
    if (src.uri.startsWith('data:')) {
      const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/.exec(src.uri)
      if (!match) throw new Error('샘플 이미지 데이터를 읽을 수 없습니다.')
      const rawExt = match[1].toLowerCase()
      const ext = rawExt === 'jpeg' ? 'jpg' : rawExt === 'png' || rawExt === 'webp' ? rawExt : 'jpg'
      const dest = `${FileSystem.cacheDirectory}dasfolio_preview_${wsTag}_${item.id}.${ext}`
      await FileSystem.writeAsStringAsync(dest, match[2], {
        encoding: FileSystem.EncodingType.Base64,
      })
      return dest
    }
    const dest = `${FileSystem.cacheDirectory}dasfolio_preview_${wsTag}_${item.id}.webp`
    const result = await FileSystem.downloadAsync(src.uri, dest, { headers: getAuthHeaders() })
    if (result.status !== 200) throw new Error('프리뷰 다운로드에 실패했습니다.')
    return result.uri
  }

  async function handleShare() {
    if (!item) return
    setDownloading(true)
    try {
      const localUri = await downloadPreviewToCache()
      if (localUri && (await Sharing.isAvailableAsync())) {
        await Sharing.shareAsync(localUri)
      }
    } catch (e) {
      Alert.alert('공유 실패', e instanceof Error ? e.message : '이미지를 준비하지 못했습니다.')
    } finally {
      setDownloading(false)
    }
  }

  async function handleSaveToPhotos() {
    if (!item) return
    setDownloading(true)
    try {
      const perm = await MediaLibrary.requestPermissionsAsync()
      if (!perm.granted) {
        Alert.alert('권한 필요', '사진 보관함 저장 권한을 허용해 주세요.')
        return
      }
      const localUri = await downloadPreviewToCache()
      if (localUri) {
        await MediaLibrary.saveToLibraryAsync(localUri)
        Alert.alert('저장 완료', '1920px 고화질 프리뷰를 기기 사진 보관함에 저장했습니다.')
      }
    } catch (e) {
      Alert.alert('저장 실패', e instanceof Error ? e.message : '사진 저장에 실패했습니다.')
    } finally {
      setDownloading(false)
    }
  }

  const fit = item?.width && item.height ? Math.min(width / item.width, height / item.height) : 0
  const imageWidth = fit && item?.width ? fit * item.width : width
  const imageHeight = fit && item?.height ? fit * item.height : height
  const currentUpdatedAt = item?.updated_at ?? currentMeta?.updated_at
  const thumbSource = Number.isFinite(currentId) && currentId > 0
    ? buildMediaImageSource('thumb', currentId, currentUpdatedAt, workspace, roleId)
    : null
  const previewSource = Number.isFinite(currentId) && currentId > 0
    ? buildMediaImageSource('preview', currentId, currentUpdatedAt, workspace, roleId)
    : null
  const prevMeta = prevId != null ? viewerMetaById[prevId] : undefined
  const nextMeta = nextId != null ? viewerMetaById[nextId] : undefined

  return (
    <View style={styles.root}>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.backdrop, backdropAnimatedStyle]} />
      <StatusBar hidden={!menus} style="light" />
      {/* Minimal Top Chrome */}
      {menus && <Animated.View style={[styles.topBar, chromeAnimatedStyle, {
        paddingTop: insets.top + 8, paddingLeft: insets.left + 12, paddingRight: insets.right + 12,
      }]}>
        <Pressable onPress={dismissViewer} style={styles.chromeBtn}>
          <X size={20} color="#FFFFFF" />
        </Pressable>
        <View style={styles.topMeta}>
          <Text style={styles.topTitle} numberOfLines={1}>
            {item?.filename || ''}
          </Text>
          {item?.captured_at ? (
            <Text style={[styles.topSub, TABULAR_NUMS]} numberOfLines={1}>
              {new Date(item.captured_at).toLocaleString('ko-KR')}{item.date_estimated ? ' (추정)' : ''}
            </Text>
          ) : null}
        </View>
        {item?.faces && item.faces.length > 0 ? (
          <Pressable
            onPress={() => setShowFaceBoxes((v) => !v)}
            style={[styles.chromeBtn, showFaceBoxes ? styles.chromeBtnActive : null]}
          >
            <UserCheck size={18} color="#FFFFFF" />
          </Pressable>
        ) : (
          <View style={{ width: 38 }} />
        )}
      </Animated.View>}

      {/* Main Media Canvas: Unified 3-Slot Physics Pager (Photo + Video) */}
      <View style={styles.stage}>
        <GestureDetector gesture={composedGesture}>
          <Animated.View style={[styles.pagerTrack, { width, height }, pagerTrackStyle]}>
            {prevId != null ? (
              <NeighborImageSlot
                key={`slot-${workspaceScope}-${prevId}`}
                mediaId={prevId}
                updatedAt={prevMeta?.updated_at}
                isVideo={prevMeta?.media_type === 'video'}
                width={width}
                height={height}
                offsetX={-slotStep}
                workspace={workspace}
                roleId={roleId}
              />
            ) : null}

            <Animated.View
              key={`slot-${workspaceScope}-${currentId}`}
              style={[styles.slotContainer, { width, height }, activeZoomStyle]}
            >
              {isActiveVideo ? (
                <VideoLightboxPlayer
                  key={`vid-${workspaceScope}-${currentId}-${item?.updated_at ?? ''}`}
                  mediaId={currentId}
                  updatedAt={item?.updated_at}
                  visible={menus}
                  pausedByGesture={pausedByGesture}
                  workspace={workspace}
                />
              ) : previewSource || thumbSource ? (
                <Image
                  source={previewSource ?? thumbSource ?? undefined}
                  placeholder={thumbSource ?? undefined}
                  placeholderContentFit="contain"
                  style={styles.fullMedia}
                  contentFit="contain"
                  transition={0}
                />
              ) : (
                <ActivityIndicator color="#FFFFFF" />
              )}
              {menus && showFaceBoxes && !isActiveVideo &&
                item?.faces?.map((f) => (
                  <View
                    key={f.id}
                    style={[
                      styles.faceBox,
                      {
                        left: (width - imageWidth) / 2 + f.bbox_x * imageWidth,
                        top: (height - imageHeight) / 2 + f.bbox_y * imageHeight,
                        width: f.bbox_w * imageWidth,
                        height: f.bbox_h * imageHeight,
                      },
                    ]}
                  >
                    {f.person_name ? (
                      <Text style={styles.faceLabel}>{f.person_name}</Text>
                    ) : null}
                  </View>
                ))}
            </Animated.View>

            {nextId != null ? (
              <NeighborImageSlot
                key={`slot-${workspaceScope}-${nextId}`}
                mediaId={nextId}
                updatedAt={nextMeta?.updated_at}
                isVideo={nextMeta?.media_type === 'video'}
                width={width}
                height={height}
                offsetX={slotStep}
                workspace={workspace}
                roleId={roleId}
              />
            ) : null}
          </Animated.View>
        </GestureDetector>

        {menus && hasPrev ? (
          <Pressable onPress={() => navigateRelative(-1)} style={[styles.navArrow, { left: insets.left + 10 }]}>
            <ChevronLeft size={22} color="#FFFFFF" />
          </Pressable>
        ) : null}
        {menus && hasNext ? (
          <Pressable onPress={() => navigateRelative(1)} style={[styles.navArrow, { right: insets.right + 10 }]}>
            <ChevronRight size={22} color="#FFFFFF" />
          </Pressable>
        ) : null}
      </View>

      {/* Minimal Bottom Action Bar */}
      {menus && stack.length > 1 && (
        <View style={[styles.stack, { bottom: insets.bottom + 61, left: insets.left, right: insets.right }]}>
          <Text style={styles.time}>비슷한 사진 · {stack.length}장</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
            {stack.map((photo) => (
              <Pressable key={photo.id} accessibilityLabel={photo.filename}
                accessibilityState={{ selected: photo.id === currentId }}
                onPress={() => { resetZoomImmediate(); setCurrentId(photo.id) }}
                style={[styles.stackItem, photo.id === currentId && { borderColor: '#0A84FF' }]}>
                <Image
                  source={buildMediaImageSource(
                    'thumb',
                    photo.id,
                    photo.id === item?.id ? item.updated_at : undefined,
                    workspace,
                    roleId,
                  )}
                  style={styles.fullMedia}
                  contentFit="cover"
                />
                <Text style={styles.badge}>{photo.kind === 'original' ? '기준' : photo.kind === 'exact' ? '동일' : '유사'}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      )}
      {menus && <View style={[styles.bottomBar, {
        paddingBottom: insets.bottom + 12, paddingLeft: insets.left + 16, paddingRight: insets.right + 16,
      }]}>
        {canCurate && item ? (
          <>
            <Pressable
              onPress={() => void patchCurrent({ favorite: !item.favorite })}
              style={styles.actionBtn}
            >
              <Heart
                size={20}
                color={item.favorite ? '#FF453A' : '#FFFFFF'}
                fill={item.favorite ? '#FF453A' : 'transparent'}
              />
            </Pressable>
            <Pressable
              onPress={() =>
                void patchCurrent({ pick_flag: item.pick_flag === 'pick' ? 'none' : 'pick' })
              }
              style={styles.actionBtn}
            >
              <Flag
                size={19}
                color={item.pick_flag === 'pick' ? '#30D158' : '#FFFFFF'}
                fill={item.pick_flag === 'pick' ? '#30D158' : 'transparent'}
              />
            </Pressable>
          </>
        ) : null}

        {canWriteOriginals &&
        canCurate &&
        item &&
        item.is_online &&
        isRotatableOriginalItem(item) &&
        !isDemoOrigin(getApiOrigin()) ? (
          <>
            <Pressable
              disabled={rotating}
              accessibilityLabel="왼쪽 90도 회전"
              onPress={() => void handleRotate(-90)}
              style={styles.actionBtn}
            >
              {rotating ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <RotateCcw size={19} color="#FFFFFF" />
              )}
            </Pressable>
            <Pressable
              disabled={rotating}
              accessibilityLabel="오른쪽 90도 회전"
              onPress={() => void handleRotate(90)}
              style={styles.actionBtn}
            >
              <RotateCw size={19} color="#FFFFFF" />
            </Pressable>
          </>
        ) : null}

        <Pressable disabled={downloading} onPress={handleShare} style={styles.actionBtn}>
          <Share2 size={19} color="#FFFFFF" />
        </Pressable>
        <Pressable disabled={downloading} onPress={handleSaveToPhotos} style={styles.actionBtn}>
          <Download size={19} color="#FFFFFF" />
        </Pressable>
        <Pressable onPress={() => setInfoOpen(true)} style={styles.actionBtn}>
          <Info size={20} color="#FFFFFF" />
        </Pressable>
      </View>}

      {/* Pull-Up Detail Inspector Sheet */}
      <Modal visible={infoOpen} transparent animationType="slide" onRequestClose={() => setInfoOpen(false)}>
        <Pressable style={[styles.sheetScrim, { backgroundColor: colors.scrim }]} onPress={() => setInfoOpen(false)}>
          <Pressable style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
            <View style={styles.sheetHandle} />
            <ScrollView contentContainerStyle={styles.sheetContent}>
              {item ? (
                <>
                  <Text style={[styles.sheetTitle, { color: colors.text }]}>{item.filename}</Text>
                  <Text style={[styles.sheetSub, TABULAR_NUMS, { color: colors.textSecondary }]}>
                    {item.width && item.height ? `${item.width} × ${item.height}` : ''}{' '}
                    {item.file_size ? `· ${formatBytes(item.file_size)}` : ''}{' '}
                    {item.is_online ? '· DAS 온라인' : '· DAS 오프라인 (캐시)'}
                  </Text>

                  {/* Rating & Culling */}
                  {canCurate ? (
                    <View style={styles.ratingRow}>
                      {[1, 2, 3, 4, 5].map((star) => (
                        <Pressable
                          key={star}
                          onPress={() =>
                            void patchCurrent({ rating: item.rating === star ? 0 : star })
                          }
                        >
                          <Star
                            size={20}
                            color={star <= item.rating ? colors.warning : colors.textMuted}
                            fill={star <= item.rating ? colors.warning : 'transparent'}
                          />
                        </Pressable>
                      ))}
                    </View>
                  ) : null}

                  {/* Device Backup Status (Owner only) */}
                  {isOwner && showBackupBadge ? (
                    <View style={[styles.infoCard, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
                      <View style={styles.rowInline}>
                        {itemBackupBadge?.kind === 'backed_up' ? (
                          <CloudCheck size={15} color={colors.positive} />
                        ) : itemBackupBadge?.kind === 'partial' ? (
                          <Cloud size={15} color="#F59E0B" />
                        ) : (
                          <CloudOff size={15} color={colors.textMuted} />
                        )}
                        <Text style={[styles.infoStrong, { color: colors.text }]}>
                          {backupPermission === 'denied'
                            ? '기기 보관함 확인 불가 (사진 권한 필요)'
                            : !itemBackupBadge
                              ? '이 기기 백업 상태 확인 중'
                              : itemBackupBadge.kind === 'backed_up'
                                ? '이 기기에서 백업됨'
                                : itemBackupBadge.kind === 'partial'
                                  ? `부분 백업됨 (${itemBackupBadge.label || '일부 일치'})`
                                  : itemBackupBadge.kind === 'offline_unverified'
                                    ? '오프라인 DAS와 일치 (연결 후 재확인)'
                                    : backupPermission === 'limited'
                                      ? '허용된 기기 사진에서 일치 없음'
                                      : '이 기기 사진 보관함에 없음'}
                        </Text>
                      </View>
                      <Text style={[styles.infoMuted, { color: colors.textSecondary }]}>
                        {backupPermission === 'denied'
                          ? '개요 탭에서 사진 접근 권한을 허용하면 이 기기 보관함과 일치 여부를 표시합니다.'
                          : !itemBackupBadge
                            ? '로컬 백업 원장과 대조 중입니다.'
                            : itemBackupBadge.kind === 'backed_up'
                              ? '이 기기의 사진 보관함에 있는 원본과 동일한 파일이 DAS에 안전하게 보존되어 있습니다.'
                              : itemBackupBadge.kind === 'partial'
                                ? '묶인 항목 중 일부만 이 기기 사진 보관함에서 일치 확인되었습니다.'
                                : itemBackupBadge.kind === 'offline_unverified'
                                  ? '해당 DAS가 오프라인 상태라 연결 후 최신 상태를 재확인합니다.'
                                  : backupPermission === 'limited'
                                    ? '일부 사진만 접근 허용된 상태라 미허용 사진은 확인되지 않습니다.'
                                    : '이 기기 사진 보관함에서 삭제되었거나 다른 경로로 백업된 DAS 원본입니다.'}
                      </Text>
                    </View>
                  ) : null}

                  {/* EXIF */}
                  {item.camera_model || item.lens_model ? (
                    <View style={[styles.infoCard, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
                      {item.camera_model ? (
                        <Text style={[styles.infoStrong, { color: colors.text }]}>{item.camera_model}</Text>
                      ) : null}
                      {item.lens_model ? (
                        <Text style={[styles.infoMuted, { color: colors.textSecondary }]}>{item.lens_model}</Text>
                      ) : null}
                      <Text style={[styles.infoMuted, TABULAR_NUMS, { color: colors.textMuted }]}>
                        {[
                          item.focal_length ? `${item.focal_length}mm` : null,
                          item.aperture ? `f/${item.aperture}` : null,
                          item.shutter_speed || null,
                          item.iso ? `ISO ${item.iso}` : null,
                        ]
                          .filter(Boolean)
                          .join('  ·  ')}
                      </Text>
                    </View>
                  ) : null}

                  {/* Location & AI Location Dismiss */}
                  {item.place_display ? (
                    <View style={[styles.infoCard, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}>
                      <View style={styles.rowBetween}>
                        <View style={styles.rowInline}>
                          <MapPin size={14} color={colors.textSecondary} />
                          <Text style={[styles.infoStrong, { color: colors.text }]}>{item.place_display}</Text>
                        </View>
                        {item.gps_source ? (
                          <Text style={[styles.sourceTag, { color: colors.textMuted }]}>
                            {item.gps_source === 'ai_estimated'
                              ? `AI 추정${item.gps_confidence ? ` ${Math.round(item.gps_confidence * 100)}%` : ''}`
                              : item.gps_source === 'inferred_folder'
                                ? '폴더 추정'
                                : item.gps_source === 'inferred_time'
                                  ? '시간 보간'
                                  : 'EXIF GPS'}
                          </Text>
                        ) : null}
                      </View>
                      {canCurate &&
                      (item.gps_source === 'ai_estimated' || item.gps_source === 'inferred_folder') ? (
                        <Pressable onPress={handleDismissAILocation} style={styles.dismissBtn}>
                          <Trash2 size={13} color={colors.danger} />
                          <Text style={[styles.dismissText, { color: colors.danger }]}>추정 위치 삭제</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}

                  {/* Albums */}
                  {item.albums.length > 0 ? (
                    <View style={styles.sectionBlock}>
                      <Text style={[styles.sectionLabel, { color: colors.textSecondary }]}>소속 앨범</Text>
                      <View style={styles.chipWrap}>
                        {item.albums.map((alb) => (
                          <View
                            key={alb.id}
                            style={[styles.chip, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}
                          >
                            <Text style={[styles.chipText, { color: colors.text }]}>{alb.name}</Text>
                            {canCurate ? (
                              <Pressable onPress={() => void handleRemoveFromAlbum(alb.id)}>
                                <X size={12} color={colors.textMuted} />
                              </Pressable>
                            ) : null}
                          </View>
                        ))}
                      </View>
                    </View>
                  ) : null}

                  {/* Tags */}
                  <View style={styles.sectionBlock}>
                    <Text style={[styles.sectionLabel, { color: colors.textSecondary }]}>태그</Text>
                    <View style={styles.chipWrap}>
                      {item.tags.map((t) => (
                        <View
                          key={`${t.id}-${t.source}`}
                          style={[styles.chip, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }]}
                        >
                          <Text style={[styles.chipText, { color: colors.text }]}>{t.name}</Text>
                          {canCurate && t.source === 'user' ? (
                            <Pressable onPress={() => void handleRemoveTag(t.id)}>
                              <X size={12} color={colors.textMuted} />
                            </Pressable>
                          ) : null}
                        </View>
                      ))}
                    </View>
                    {canCurate ? (
                      <View style={styles.tagInputRow}>
                        <TextInput
                          value={newTag}
                          onChangeText={setNewTag}
                          placeholder="태그 추가…"
                          placeholderTextColor={colors.textMuted}
                          style={[
                            styles.tagInput,
                            { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.text },
                          ]}
                        />
                        <Pressable
                          onPress={handleAddTag}
                          style={[styles.tagAddBtn, { backgroundColor: colors.text }]}
                        >
                          <Plus size={15} color={colors.bg} />
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                </>
              ) : null}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  backdrop: {
    backgroundColor: '#000000',
  },
  pagerTrack: {
    position: 'relative',
    overflow: 'visible',
  },
  slotContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoPosterBadge: {
    position: 'absolute',
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  playback: {
    position: 'absolute', flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 14, backgroundColor: 'rgba(0,0,0,0.65)', borderRadius: 16,
  },
  time: { color: '#fff', fontSize: 12, ...TABULAR_NUMS },
  track: { flex: 1, height: 44, justifyContent: 'center' },
  rail: { height: 4, borderRadius: 2, backgroundColor: '#ffffff55', overflow: 'hidden' },
  stack: { position: 'absolute', gap: 5, padding: 8, backgroundColor: 'rgba(0,0,0,0.55)' },
  stackItem: { width: 56, height: 56, borderRadius: 9, borderWidth: 2, borderColor: 'transparent', overflow: 'hidden' },
  badge: { position: 'absolute', bottom: 0, color: '#fff', backgroundColor: '#0009', fontSize: 10, paddingHorizontal: 3 },
  topBar: {
    position: 'absolute', top: 0, left: 0, right: 0, zIndex: 2, backgroundColor: 'rgba(0,0,0,0.5)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
  },
  chromeBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  chromeBtnActive: {
    backgroundColor: 'rgba(10,132,255,0.55)',
  },
  topMeta: {
    flex: 1,
    alignItems: 'center',
    paddingHorizontal: SPACING.sm,
  },
  topTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  topSub: {
    color: 'rgba(255,255,255,0.6)',
    fontSize: 11,
  },
  stage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mediaBox: {
    position: 'relative',
  },
  fullMedia: {
    width: '100%',
    height: '100%',
  },
  faceBox: {
    position: 'absolute',
    borderWidth: 1.5,
    borderColor: '#0A84FF',
    borderRadius: 4,
  },
  faceLabel: {
    position: 'absolute',
    bottom: -18,
    left: 0,
    backgroundColor: 'rgba(0,0,0,0.75)',
    color: '#FFFFFF',
    fontSize: 10,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
  },
  navArrow: {
    position: 'absolute',
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  bottomBar: {
    position: 'absolute', bottom: 0, left: 0, right: 0, backgroundColor: 'rgba(0,0,0,0.5)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingVertical: SPACING.md,
    paddingHorizontal: SPACING.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.12)',
  },
  actionBtn: {
    padding: 8,
  },
  sheetScrim: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    maxHeight: '78%',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(142,142,147,0.45)',
    alignSelf: 'center',
    marginBottom: 8,
  },
  sheetContent: {
    padding: SPACING.lg,
    paddingBottom: 36,
    gap: SPACING.md,
  },
  sheetTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  sheetSub: {
    fontSize: 12,
  },
  ratingRow: {
    flexDirection: 'row',
    gap: 10,
    paddingVertical: 4,
  },
  infoCard: {
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: SPACING.md,
    gap: 4,
  },
  infoStrong: {
    fontSize: 13,
    fontWeight: '600',
  },
  infoMuted: {
    fontSize: 12,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  rowInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  sourceTag: {
    fontSize: 11,
  },
  dismissBtn: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
  },
  dismissText: {
    fontSize: 12,
    fontWeight: '500',
  },
  sectionBlock: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: RADII.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: {
    fontSize: 12,
  },
  tagInputRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  tagInput: {
    flex: 1,
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
  },
  tagAddBtn: {
    width: 38,
    borderRadius: RADII.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
