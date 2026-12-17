import React, { useCallback, useEffect, useMemo, useState } from 'react'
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
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated'
import { scheduleOnRN } from 'react-native-worklets'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as FileSystem from 'expo-file-system/legacy'
import * as MediaLibrary from 'expo-media-library'
import * as Sharing from 'expo-sharing'
import * as Haptics from 'expo-haptics'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Flag,
  Heart,
  Info,
  MapPin,
  Maximize,
  Pause,
  Play,
  Plus,
  Share2,
  Star,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react-native'
import { formatBytes } from '@contracts/types'
import {
  buildMediaImageSource,
  buildVideoStreamSource,
  getAuthHeaders,
  mobileApi,
} from '@/api/client'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, SPACING, TABULAR_NUMS } from '@/theme/tokens'

function clock(seconds: number) {
  const t = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0')
}

function VideoLightboxPlayer({ mediaId, visible, toggle }: {
  mediaId: number
  visible: boolean
  toggle: () => void
}) {
  const source = useMemo(() => buildVideoStreamSource(mediaId), [mediaId])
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

  return (
    <View style={styles.fullMedia}>
      <VideoView ref={view} player={player} style={styles.fullMedia} nativeControls={false} contentFit="contain" />
      <Pressable style={StyleSheet.absoluteFill} onPress={toggle}
        accessibilityLabel={visible ? '메뉴 숨기기' : '메뉴 보기'} />
      {visible && (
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
  const hasScope = useSessionStore((s) => s.hasScope)

  const [currentId, setCurrentId] = useState<number>(initialId)
  const [infoOpen, setInfoOpen] = useState(false)
  const [showFaceBoxes, setShowFaceBoxes] = useState(false)
  const [newTag, setNewTag] = useState('')
  const [downloading, setDownloading] = useState(false)

  const canCurate = hasScope('curate:write')
  const canStreamVideo = hasScope('video:stream')

  const detailQuery = useQuery({
    queryKey: ['mobile-media-detail', currentId],
    queryFn: () => mobileApi.getMediaDetail(currentId),
    enabled: Number.isFinite(currentId) && currentId > 0,
  })

  const item = detailQuery.data?.item
  const etag = detailQuery.data?.etag ?? null

  const [anchor, setAnchor] = useState(initialId)
  const stackQuery = useQuery({
    queryKey: ['mobile-photo-stack', anchor],
    queryFn: () => mobileApi.getPhotoStack(anchor),
    enabled: item?.id === anchor && item.media_type !== 'video',
    staleTime: 60_000,
    retry: false,
  })
  const stack = stackQuery.data ?? []
  const currentIdx = viewerIds.indexOf(anchor)
  const hasPrev = currentIdx > 0
  const hasNext = currentIdx >= 0 && currentIdx < viewerIds.length - 1

  // Prefetch adjacent photo metadata so left/right swipes feel instantaneous
  useEffect(() => {
    if (currentIdx < 0) return
    const neighbors = [viewerIds[currentIdx - 1], viewerIds[currentIdx + 1]].filter(
      (nid): nid is number => typeof nid === 'number' && nid > 0,
    )
    for (const nid of neighbors) {
      void queryClient.prefetchQuery({
        queryKey: ['mobile-media-detail', nid],
        queryFn: () => mobileApi.getMediaDetail(nid),
        staleTime: 60_000,
      })
    }
  }, [currentIdx, viewerIds, queryClient])

  // Pinch, double-tap zoom & horizontal swipe-to-page shared values
  const scale = useSharedValue(1)
  const savedScale = useSharedValue(1)
  const dismissScale = useSharedValue(1)
  const chromeOpacity = useSharedValue(1)
  const translateX = useSharedValue(0)
  const translateY = useSharedValue(0)
  const savedX = useSharedValue(0)
  const savedY = useSharedValue(0)
  const dragAxis = useSharedValue(0) // 0: none, 1: horizontal swipe, 2: vertical pull-down dismiss
  const hasPrevSV = useSharedValue(hasPrev)
  const hasNextSV = useSharedValue(hasNext)

  useEffect(() => {
    hasPrevSV.value = hasPrev
    hasNextSV.value = hasNext
  }, [hasPrev, hasNext, hasPrevSV, hasNextSV])

  const resetZoomImmediate = useCallback(() => {
    scale.value = 1
    savedScale.value = 1
    dismissScale.value = 1
    chromeOpacity.value = 1
    translateX.value = 0
    translateY.value = 0
    savedX.value = 0
    savedY.value = 0
    dragAxis.value = 0
  }, [scale, savedScale, dismissScale, chromeOpacity, translateX, translateY, savedX, savedY, dragAxis])

  const dismissViewer = useCallback(() => {
    router.back()
  }, [router])

  const navigateRelative = useCallback(
    (delta: -1 | 1) => {
      const idx = viewerIds.indexOf(anchor)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= viewerIds.length) {
        translateX.value = withTiming(0, { duration: 180 })
        return
      }
      void Haptics.selectionAsync()
      resetZoomImmediate()
      setAnchor(viewerIds[nextIdx])
      setCurrentId(viewerIds[nextIdx])
    },
    [viewerIds, anchor, resetZoomImmediate, translateX],
  )

  const pinchGesture = Gesture.Pinch()
    .onUpdate((e) => {
      const next = Math.max(1, Math.min(5, savedScale.value * e.scale))
      scale.value = next
    })
    .onEnd(() => {
      savedScale.value = scale.value
      if (scale.value <= 1.05) {
        scale.value = withTiming(1)
        savedScale.value = 1
        translateX.value = withTiming(0)
        translateY.value = withTiming(0)
        savedX.value = 0
        savedY.value = 0
      }
    })

  const panGesture = Gesture.Pan()
    // Keep the leftmost 24pt edge free for iOS native edge swipe-back navigation
    .hitSlop({ left: -24 })
    .minDistance(8)
    .onBegin(() => {
      dragAxis.value = 0
    })
    .onUpdate((e) => {
      if (scale.value > 1.02) {
        translateX.value = savedX.value + e.translationX
        translateY.value = savedY.value + e.translationY
        return
      }

      const dx = e.translationX
      const dy = e.translationY
      if (dragAxis.value === 0) {
        if (Math.abs(dy) > 10 && dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15) {
          dragAxis.value = 2
        } else if (Math.abs(dx) > 10) {
          dragAxis.value = 1
        } else {
          return
        }
      }

      if (dragAxis.value === 2) {
        // Pull-down to dismiss: drag image downward with subtle scale & chrome fade
        const clampedDy = Math.max(0, dy)
        translateY.value = clampedDy
        translateX.value = dx * 0.25
        dismissScale.value = Math.max(0.82, 1 - clampedDy / 1100)
        chromeOpacity.value = Math.max(0.15, 1 - clampedDy / 260)
      } else {
        // Horizontal swipe paging at 1x zoom with soft rubber-band at edges
        const atEdge = (dx > 0 && !hasPrevSV.value) || (dx < 0 && !hasNextSV.value)
        translateX.value = atEdge ? dx * 0.25 : dx
        translateY.value = 0
      }
    })
    .onEnd((e) => {
      if (scale.value > 1.02) {
        savedX.value = translateX.value
        savedY.value = translateY.value
        return
      }

      if (dragAxis.value === 2) {
        const shouldDismiss = e.translationY > 105 || e.velocityY > 620
        if (shouldDismiss) {
          chromeOpacity.value = withTiming(0, { duration: 140 })
          translateY.value = withTiming(height * 0.85, { duration: 160 }, (finished) => {
            if (finished) scheduleOnRN(dismissViewer)
          })
        } else {
          translateX.value = withTiming(0, { duration: 180 })
          translateY.value = withTiming(0, { duration: 180 })
          dismissScale.value = withTiming(1, { duration: 180 })
          chromeOpacity.value = withTiming(1, { duration: 180 })
        }
        dragAxis.value = 0
        savedX.value = 0
        savedY.value = 0
        return
      }

      const swipeThreshold = Math.min(90, width * 0.18)
      const goNext = (e.translationX < -swipeThreshold || e.velocityX < -420) && hasNextSV.value
      const goPrev = (e.translationX > swipeThreshold || e.velocityX > 420) && hasPrevSV.value
      if (goNext) {
        translateX.value = withTiming(-width, { duration: 140 }, (finished) => {
          if (finished) scheduleOnRN(navigateRelative, 1)
        })
      } else if (goPrev) {
        translateX.value = withTiming(width, { duration: 140 }, (finished) => {
          if (finished) scheduleOnRN(navigateRelative, -1)
        })
      } else {
        translateX.value = withTiming(0, { duration: 180 })
      }
      dragAxis.value = 0
      savedX.value = 0
      savedY.value = 0
    })

  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd(() => {
      if (scale.value > 1.2) {
        scale.value = withTiming(1)
        savedScale.value = 1
        translateX.value = withTiming(0)
        translateY.value = withTiming(0)
        savedX.value = 0
        savedY.value = 0
      } else {
        scale.value = withTiming(2.5)
        savedScale.value = 2.5
      }
    })

  const singleTap = Gesture.Tap().maxDistance(10).onEnd((_event, success) => {
    if (success) scheduleOnRN(toggleMenus)
  })
  const composedGesture = Gesture.Simultaneous(Gesture.Exclusive(doubleTap, singleTap), pinchGesture, panGesture)

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value * dismissScale.value },
    ],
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
      await mobileApi.patchMedia(item.id, patch, etag)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] }),
        queryClient.invalidateQueries({ queryKey: ['mobile-timeline'] }),
      ])
    } catch (e) {
      Alert.alert('수정 실패', e instanceof Error ? e.message : '다른 기기에서 먼저 수정되었습니다.')
    }
  }

  async function handleAddTag() {
    if (!item || !newTag.trim() || !canCurate) return
    try {
      await mobileApi.batchMedia({ media_ids: [item.id], add_tags: [newTag.trim()] })
      setNewTag('')
      await queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] })
    } catch (e) {
      Alert.alert('태그 추가 실패', e instanceof Error ? e.message : '요청 실패')
    }
  }

  async function handleRemoveTag(tagId: number) {
    if (!item || !canCurate) return
    try {
      await mobileApi.batchMedia({ media_ids: [item.id], remove_tag_ids: [tagId] })
      await queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] })
    } catch {
      // ignore
    }
  }

  async function handleRemoveFromAlbum(albumId: number) {
    if (!item || !canCurate) return
    try {
      await mobileApi.removeFromAlbum(albumId, item.id)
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
      await mobileApi.dismissAILocation(item.id)
      await queryClient.invalidateQueries({ queryKey: ['mobile-media-detail', item.id] })
      Alert.alert('삭제 완료', '추정 위치 정보를 제거했습니다.')
    } catch (e) {
      Alert.alert('삭제 실패', e instanceof Error ? e.message : '요청 실패')
    }
  }

  async function downloadPreviewToCache(): Promise<string | null> {
    if (!item) return null
    const src = buildMediaImageSource('preview', item.id, item.updated_at)
    const dest = `${FileSystem.cacheDirectory}dasfolio_preview_${item.id}.webp`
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
  const thumbSource = Number.isFinite(currentId) && currentId > 0
    ? buildMediaImageSource('thumb', currentId, item?.updated_at)
    : null
  const previewSource = item ? buildMediaImageSource('preview', item.id, item.updated_at) : null

  return (
    <View style={styles.root}>
      <StatusBar hidden={!menus} style="light" />
      {/* Minimal Top Chrome */}
      {menus && <Animated.View style={[styles.topBar, chromeAnimatedStyle, {
        paddingTop: insets.top + 8, paddingLeft: insets.left + 12, paddingRight: insets.right + 12,
      }]}>
        <Pressable onPress={() => router.back()} style={styles.chromeBtn}>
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

      {/* Main Media Canvas */}
      <View style={styles.stage}>
        {item?.media_type === 'video' && canStreamVideo && item.is_online ? (
          <VideoLightboxPlayer key={item.id} mediaId={item.id} visible={menus} toggle={toggleMenus} />
        ) : (
          <GestureDetector gesture={composedGesture}>
            <Animated.View style={[styles.mediaBox, { width, height }, animatedStyle]}>
              {previewSource || thumbSource ? (
                <Image
                  key={currentId}
                  source={previewSource ?? thumbSource ?? undefined}
                  placeholder={thumbSource ?? undefined}
                  placeholderContentFit="contain"
                  style={styles.fullMedia}
                  contentFit="contain"
                  transition={90}
                />
              ) : (
                <ActivityIndicator color="#FFFFFF" />
              )}
              {menus && showFaceBoxes &&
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
          </GestureDetector>
        )}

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
                <Image source={buildMediaImageSource('thumb', photo.id)} style={styles.fullMedia} contentFit="cover" />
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
    backgroundColor: '#000000',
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
