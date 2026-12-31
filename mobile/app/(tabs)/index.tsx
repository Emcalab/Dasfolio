import { LinkAlbum } from '@/components/LinkAlbum'
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react'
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
import { SafeAreaView } from 'react-native-safe-area-context'
import { useFocusEffect, useRouter } from 'expo-router'
import { FlashList } from '@shopify/flash-list'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import * as Haptics from 'expo-haptics'
import {
  Calendar,
  CheckSquare,
  Flag,
  FolderPlus,
  Heart,
  Layers,
  Pencil,
  X,
} from 'lucide-react-native'
import { parseMediaTypes, toggleMediaType, type MobileFilter, type MobileMediaItem, type MobileWorkspaceMode } from '@contracts/types'
import { mobileApi } from '@/api/client'
import { MetadataEditor } from '@/components/MetadataEditor'
import { MediaTile } from '@/components/MediaTile'
import { EmptyState, FilterPill, ScreenHeader } from '@/components/MinimalPrimitives'
import { TimelineDateScrubber } from '@/components/TimelineDateScrubber'
import { WorkspaceSwitcher } from '@/components/WorkspaceSwitcher'
import type { ScrubberStop } from '@/utils/timelineScrubber'
import { useBackupBadgeStore } from '@/store/backupBadgeStore'
import { useBackupStore } from '@/store/backupStore'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, SPACING, TABULAR_NUMS } from '@/theme/tokens'

const PAGE_SIZE = 90

const GridRowSeparator = () => <View style={{ height: SPACING.gridGap }} />

const BackupStatusBanner = memo(function BackupStatusBanner({ isOwner }: { isOwner: boolean }) {
  const { colors } = useTheme()
  const router = useRouter()
  const backupProgress = useBackupStore((s) => s.progress)
  if (!isOwner || !backupProgress.running || backupProgress.mode !== 'backup') {
    return null
  }
  const countLabel =
    backupProgress.totalAssets != null && backupProgress.totalAssets > 0
      ? `${backupProgress.scannedAssets.toLocaleString()} / ${backupProgress.totalAssets.toLocaleString()}장`
      : `스캔 ${backupProgress.scannedAssets.toLocaleString()}건`
  return (
    <Pressable
      onPress={() => router.push('/(tabs)/overview')}
      style={[
        styles.backupStatusBanner,
        { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong },
      ]}
    >
      <ActivityIndicator size="small" color={colors.accent} />
      <View style={{ flex: 1 }}>
        <Text style={[styles.backupStatusText, { color: colors.text }]} numberOfLines={1}>
          {backupProgress.currentFilename
            ? `업로드 중: ${backupProgress.currentFilename}${
                backupProgress.currentBytesTotal > 0
                  ? ` (${Math.min(100, Math.round((backupProgress.currentBytesSent / backupProgress.currentBytesTotal) * 100))}%)`
                  : ''
              }`
            : backupProgress.phaseLabel || '자동 백업 진행 중...'}
        </Text>
        <Text style={[styles.backupStatusSub, TABULAR_NUMS, { color: colors.textMuted }]} numberOfLines={1}>
          {countLabel} · 업로드 {backupProgress.uploadedThisRun.toLocaleString()}건 · 중복 건너뜀 {backupProgress.skippedThisRun.toLocaleString()}건
        </Text>
      </View>
    </Pressable>
  )
})

export default function TimelineScreen() {
  const { colors } = useTheme()
  const { width } = useWindowDimensions()
  const router = useRouter()
  const queryClient = useQueryClient()

  const meta = useSessionStore((s) => s.meta)
  const prefs = useSessionStore((s) => s.prefs)
  const updatePrefs = useSessionStore((s) => s.updatePrefs)
  const hasScope = useSessionStore((s) => s.hasScope)
  const canCurateIn = useSessionStore((s) => s.canCurateIn)
  const isOwner = meta?.preset === 'owner'
  const [workspace, setWorkspace] = useState<MobileWorkspaceMode>('shared')
  const effWorkspace: MobileWorkspaceMode = meta?.roleId ? workspace : 'shared'
  const workspaceScope = `${effWorkspace}:${meta?.roleId || 'owner'}`
  const showBackupBadge = useBackupStore((s) => s.prefs.showBackedUpBadge)
  const backupEnabled = useBackupStore((s) => s.prefs.enabled)
  const resolvePageBadges = useBackupStore((s) => s.resolvePageBadges)
  const syncPresenceOnly = useBackupStore((s) => s.syncPresenceOnly)
  const triggerBadgeScan = useBackupStore((s) => s.triggerBadgeScan)
  const badgeRevision = useBackupBadgeStore((s) => s.revision)
  const setViewerItems = useViewerStore((s) => s.setItems)

  const [selectedYear, setSelectedYear] = useState<number | undefined>(undefined)
  const [selectedMonth, setSelectedMonth] = useState<number | undefined>(undefined)
  const [mediaType, setMediaType] = useState<string | undefined>(undefined)
  const [stackSimilar, setStackSimilar] = useState(true)
  const [onlyFavorite, setOnlyFavorite] = useState(false)
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest')
  const [yearModalOpen, setYearModalOpen] = useState(false)
  const [jumpTarget, setJumpTarget] = useState<{ year: number; month: number; label: string } | null>(null)
  const [visibleDate, setVisibleDate] = useState<string | null>(null)
  const listRef = React.useRef<any>(null)
  const viewabilityConfigRef = React.useRef({ itemVisiblePercentThreshold: 20 })
  const onViewableItemsChangedRef = React.useRef(
    ({ viewableItems }: { viewableItems: Array<{ item?: MobileMediaItem }> }) => {
      const first = viewableItems.find((v) => v.item?.captured_at)?.item?.captured_at
      if (first) setVisibleDate(first)
    },
  )

  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [editing, setEditing] = useState(false)
  const [albumModalOpen, setAlbumModalOpen] = useState(false)
  const [newAlbumName, setNewAlbumName] = useState('')
  const [smartModalOpen, setSmartModalOpen] = useState(false)
  const [smartName, setSmartName] = useState('')

  const canCurate = canCurateIn(effWorkspace)
  const columns = prefs.gridColumns
  const tileSize = Math.floor((width - SPACING.gridGap * (columns - 1)) / columns)

  const scrubberFilter = useMemo<MobileFilter>(() => {
    const f: MobileFilter = { stack_pairs: prefs.stackRawJpg, sort: sortOrder }
    if (mediaType) f.media_type = mediaType
    if (onlyFavorite) f.favorite = true
    return f
  }, [prefs.stackRawJpg, sortOrder, mediaType, onlyFavorite])

  const activeFilter = useMemo<MobileFilter>(() => {
    const f: MobileFilter = { ...scrubberFilter }
    if (selectedYear) f.year = selectedYear
    if (selectedMonth) f.month = selectedMonth
    if (!selectedYear && jumpTarget) {
      f.start_year = jumpTarget.year
      f.start_month = jumpTarget.month
    }
    return f
  }, [scrubberFilter, selectedYear, selectedMonth, jumpTarget])

  useEffect(() => {
    setJumpTarget(null)
    setVisibleDate(null)
  }, [scrubberFilter])

  const bucketsQuery = useQuery({
    queryKey: ['mobile-buckets', workspaceScope, scrubberFilter],
    queryFn: () => mobileApi.getTimelineBuckets(scrubberFilter, effWorkspace),
  })

  const handleScrubberJump = useCallback((stop: ScrubberStop, isFirstStop: boolean) => {
    setSelectedYear(undefined)
    setSelectedMonth(undefined)
    if (isFirstStop) {
      setJumpTarget(null)
      setVisibleDate(null)
    } else {
      setJumpTarget({ year: stop.year, month: stop.month, label: stop.label })
      setVisibleDate(`${stop.year}-${String(stop.month).padStart(2, '0')}-01`)
    }
    listRef.current?.scrollToOffset?.({ offset: 0, animated: false })
  }, [])

  const albumsQuery = useQuery({
    queryKey: ['mobile-albums', workspaceScope],
    queryFn: () => mobileApi.listAlbums(effWorkspace),
    enabled: albumModalOpen,
  })

  const mediaQuery = useInfiniteQuery({
    queryKey: ['mobile-timeline', workspaceScope, activeFilter, stackSimilar],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      mobileApi.queryMedia(activeFilter, PAGE_SIZE, pageParam, stackSimilar, signal, effWorkspace),
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((sum, p) => sum + p.items.length, 0)
      return loaded < lastPage.total ? loaded : undefined
    },
  })

  const items = useMemo<MobileMediaItem[]>(
    () => mediaQuery.data?.pages.flatMap((p) => p.items) ?? [],
    [mediaQuery.data],
  )
  const totalCount = mediaQuery.data?.pages[0]?.total ?? 0

  const canShowBadgesHere =
    !meta?.debugImpersonating &&
    showBackupBadge &&
    ((effWorkspace === 'shared' && isOwner && !meta?.roleId) ||
      (effWorkspace === 'personal' && Boolean(meta?.roleId)))

  useEffect(() => {
    if (canShowBadgesHere && items.length > 0) {
      void resolvePageBadges(items)
    }
  }, [canShowBadgesHere, items, badgeRevision, resolvePageBadges])

  useFocusEffect(
    useCallback(() => {
      if (canShowBadgesHere) {
        void syncPresenceOnly()
      }
    }, [canShowBadgesHere, syncPresenceOnly]),
  )

  const years = useMemo(() => {
    const map = new Map<number, number>()
    for (const b of bucketsQuery.data?.buckets ?? []) {
      map.set(b.year, (map.get(b.year) ?? 0) + b.count)
    }
    return Array.from(map.entries()).sort((a, b) => b[0] - a[0])
  }, [bucketsQuery.data])

  function toggleSelect(id: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      if (next.size === 0) setSelectionMode(false)
      return next
    })
  }

  function openMetadataEditor() {
    const visible = new Set(items.map((item) => item.id))
    const remaining = Array.from(selectedIds).filter((id) => visible.has(id))
    if (remaining.length !== selectedIds.size) {
      setSelectedIds(new Set(remaining))
      setSelectionMode(remaining.length > 0)
      Alert.alert('목록이 변경되었습니다', '현재 목록에서 빠진 항목을 제외했습니다. 선택을 다시 확인해 주세요.')
      return
    }
    setEditing(true)
  }

  function handleTilePress(item: MobileMediaItem) {
    if (selectionMode) {
      toggleSelect(item.id)
      return
    }
    setViewerItems(items, effWorkspace)
    router.push(`/viewer/${item.id}`)
  }

  function handleTileLongPress(item: MobileMediaItem) {
    if (!canCurate) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    setSelectionMode(true)
    setSelectedIds((prev) => new Set(prev).add(item.id))
  }

  async function runBatch(payload: Parameters<typeof mobileApi.batchMedia>[0], label: string) {
    try {
      await mobileApi.batchMedia(payload, effWorkspace)
      setSelectionMode(false)
      setSelectedIds(new Set())
      await queryClient.invalidateQueries({ queryKey: ['mobile-timeline', workspaceScope] })
      Alert.alert('완료', label)
    } catch (e) {
      Alert.alert('실패', e instanceof Error ? e.message : '일괄 작업에 실패했습니다.')
    }
  }

  async function handleSaveToNewAlbum() {
    const clean = newAlbumName.trim()
    if (!clean) return
    try {
      await mobileApi.saveAlbumFromFilter(
        {
          mode: 'create',
          name: clean,
          media_ids: selectionMode && selectedIds.size > 0 ? Array.from(selectedIds) : null,
          filter: selectionMode && selectedIds.size > 0 ? undefined : activeFilter,
        },
        effWorkspace,
      )
      setNewAlbumName('')
      setAlbumModalOpen(false)
      setSelectionMode(false)
      setSelectedIds(new Set())
      await queryClient.invalidateQueries({ queryKey: ['mobile-albums', workspaceScope] })
      Alert.alert('저장 완료', `'${clean}' 앨범에 저장했습니다.`)
    } catch (e) {
      Alert.alert('실패', e instanceof Error ? e.message : '앨범 저장에 실패했습니다.')
    }
  }

  async function handleAppendToAlbum(albumId: number, albumName: string) {
    try {
      await mobileApi.saveAlbumFromFilter(
        {
          mode: 'append',
          album_id: albumId,
          media_ids: selectionMode && selectedIds.size > 0 ? Array.from(selectedIds) : null,
          filter: selectionMode && selectedIds.size > 0 ? undefined : activeFilter,
        },
        effWorkspace,
      )
      setAlbumModalOpen(false)
      setSelectionMode(false)
      setSelectedIds(new Set())
      await queryClient.invalidateQueries({ queryKey: ['mobile-albums', workspaceScope] })
      Alert.alert('추가 완료', `'${albumName}' 앨범에 추가했습니다.`)
    } catch (e) {
      Alert.alert('실패', e instanceof Error ? e.message : '앨범 추가에 실패했습니다.')
    }
  }

  async function handleSaveSmartCategory() {
    const clean = smartName.trim()
    if (!clean) return
    try {
      await mobileApi.createSmartCategory(clean, activeFilter, 'sparkles', effWorkspace)
      setSmartName('')
      setSmartModalOpen(false)
      await queryClient.invalidateQueries({ queryKey: ['mobile-smart-categories'] })
      Alert.alert('저장 완료', `'${clean}' 스마트 필터를 저장했습니다.`)
    } catch (e) {
      Alert.alert('실패', e instanceof Error ? e.message : '스마트 필터 저장 실패')
    }
  }

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.bg }]} edges={['top']}>
      <ScreenHeader
        title={selectionMode ? `${selectedIds.size}장 선택됨` : '사진'}
        subtitle={
          selectionMode
            ? '하단 바에서 일괄 작업 적용'
            : `${totalCount.toLocaleString('ko-KR')}개 항목${selectedYear ? ` · ${selectedYear}년` : ''}`
        }
        right={
          selectionMode ? (
            <Pressable
              onPress={() => {
                setSelectionMode(false)
                setSelectedIds(new Set())
              }}
              style={[styles.iconBtn, { backgroundColor: colors.surfaceElevated }]}
            >
              <X size={16} color={colors.text} />
            </Pressable>
          ) : (
            <>
              <Pressable
                onPress={() => setYearModalOpen(true)}
                style={[
                  styles.iconBtn,
                  { backgroundColor: selectedYear ? colors.text : colors.surfaceElevated },
                ]}
              >
                <Calendar size={16} color={selectedYear ? colors.bg : colors.text} />
              </Pressable>
              {canCurate ? (
                <Pressable
                  onPress={() => setSelectionMode(true)}
                  style={[styles.iconBtn, { backgroundColor: colors.surfaceElevated }]}
                >
                  <CheckSquare size={16} color={colors.text} />
                </Pressable>
              ) : null}
            </>
          )
        }
      />

      <WorkspaceSwitcher
        kind="photos"
        value={effWorkspace}
        onChange={(next) => {
          if (next !== effWorkspace) {
            setSelectionMode(false)
            setSelectedIds(new Set())
            setJumpTarget(null)
            setVisibleDate(null)
            setWorkspace(next)
          }
        }}
      />

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterBar}
        style={[styles.filterBarWrap, { borderBottomColor: colors.border }]}
      >
        <FilterPill
          label={sortOrder === 'oldest' ? '오래된순 ↑' : '최신순 ↓'}
          active={sortOrder === 'oldest'}
          onPress={() => setSortOrder((prev) => (prev === 'newest' ? 'oldest' : 'newest'))}
        />
        <FilterPill label="비슷한 사진 묶기" active={stackSimilar}
          onPress={() => {
            setSelectedIds(new Set())
            setStackSimilar((value) => !value)
          }} />
        <FilterPill label="전체" active={parseMediaTypes(mediaType).length === 0} onPress={() => setMediaType(undefined)} />
        <FilterPill
          label="사진"
          active={parseMediaTypes(mediaType).includes('photo')}
          onPress={() => setMediaType((prev) => toggleMediaType(prev, 'photo'))}
        />
        <FilterPill
          label="RAW"
          active={parseMediaTypes(mediaType).includes('raw')}
          onPress={() => setMediaType((prev) => toggleMediaType(prev, 'raw'))}
        />
        <FilterPill
          label="동영상"
          active={parseMediaTypes(mediaType).includes('video')}
          onPress={() => setMediaType((prev) => toggleMediaType(prev, 'video'))}
        />
        <FilterPill
          label="즐겨찾기"
          active={onlyFavorite}
          onPress={() => setOnlyFavorite((v) => !v)}
        />
        <FilterPill
          label="RAW+JPG 묶기"
          active={prefs.stackRawJpg}
          onPress={() => void updatePrefs({ stackRawJpg: !prefs.stackRawJpg })}
        />
        {canCurate && (selectedYear || mediaType || onlyFavorite) ? (
          <>
            <FilterPill label="앨범 저장" onPress={() => setAlbumModalOpen(true)} />
            {!selectionMode && <LinkAlbum filter={activeFilter} />}
            <FilterPill label="스마트 필터 저장" onPress={() => setSmartModalOpen(true)} />
          </>
        ) : null}
      </ScrollView>

      <BackupStatusBanner isOwner={isOwner} />

      {jumpTarget ? (
        <View
          style={[
            styles.jumpBanner,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong },
          ]}
        >
          <Calendar size={14} color={colors.accent} />
          <Text style={[styles.jumpBannerText, TABULAR_NUMS, { color: colors.text }]}>
            {jumpTarget.label}부터 보는 중
          </Text>
          <Pressable
            onPress={() => {
              setJumpTarget(null)
              setVisibleDate(null)
              listRef.current?.scrollToOffset?.({ offset: 0, animated: false })
            }}
            hitSlop={8}
          >
            <Text style={[styles.jumpBannerReset, { color: colors.accent }]}>맨 위로</Text>
          </Pressable>
        </View>
      ) : null}

      {mediaQuery.isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.textMuted} />
        </View>
      ) : items.length === 0 ? (
        <EmptyState
          title="표시할 사진이 없습니다"
          subtitle="필터를 초기화하거나 Mac에서 DAS 연결 상태를 확인해 주세요."
          actionLabel={selectedYear || mediaType || onlyFavorite || jumpTarget ? '필터 초기화' : '새로고침'}
          onAction={() => {
            setSelectedYear(undefined)
            setSelectedMonth(undefined)
            setMediaType(undefined)
            setOnlyFavorite(false)
            setJumpTarget(null)
            void mediaQuery.refetch()
          }}
        />
      ) : (
        <View style={{ flex: 1, position: 'relative' }}>
          <FlashList
            ref={listRef}
            data={items}
            numColumns={columns}
            key={columns}
            keyExtractor={(item) => String(item.id)}
            viewabilityConfig={viewabilityConfigRef.current}
            onViewableItemsChanged={onViewableItemsChangedRef.current}
            refreshing={mediaQuery.isRefetching && !mediaQuery.isFetchingNextPage}
            onRefresh={() => {
              void mediaQuery.refetch()
              if (isOwner && showBackupBadge) {
                void syncPresenceOnly()
                if (!backupEnabled) {
                  void triggerBadgeScan()
                }
              }
            }}
            onEndReached={() => {
              if (mediaQuery.hasNextPage && !mediaQuery.isFetchingNextPage) {
                void mediaQuery.fetchNextPage()
              }
            }}
            onEndReachedThreshold={0.5}
            ItemSeparatorComponent={GridRowSeparator}
            renderItem={({ item, index }) => (
              <View style={{ marginRight: (index + 1) % columns === 0 ? 0 : SPACING.gridGap }}>
                <MediaTile
                  item={item}
                  size={tileSize}
                  workspace={effWorkspace}
                  selectionMode={selectionMode}
                  selected={selectedIds.has(item.id)}
                  onPress={() => handleTilePress(item)}
                  onLongPress={() => handleTileLongPress(item)}
                />
              </View>
            )}
            ListFooterComponent={
              mediaQuery.isFetchingNextPage ? (
                <View style={styles.footerLoader}>
                  <ActivityIndicator size="small" color={colors.textMuted} />
                </View>
              ) : (
                <View style={{ height: selectionMode ? 100 : 24 }} />
              )
            }
          />
          {!selectionMode && (bucketsQuery.data?.buckets.length ?? 0) >= 2 ? (
            <TimelineDateScrubber
              buckets={bucketsQuery.data?.buckets ?? []}
              activeDate={visibleDate ?? items[0]?.captured_at ?? null}
              onJump={handleScrubberJump}
            />
          ) : null}
        </View>
      )}

      {selectionMode && selectedIds.size > 0 && canCurate ? (
        <View
          style={[
            styles.batchBar,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong },
          ]}
        >
          <Pressable
            onPress={() =>
              void runBatch(
                { media_ids: Array.from(selectedIds), favorite: true },
                `${selectedIds.size}장을 즐겨찾기에 추가했습니다.`,
              )
            }
            style={styles.batchBtn}
          >
            <Heart size={16} color={colors.text} />
            <Text style={[styles.batchLabel, { color: colors.text }]}>즐겨찾기</Text>
          </Pressable>
          <Pressable
            onPress={() =>
              void runBatch(
                { media_ids: Array.from(selectedIds), pick_flag: 'pick' },
                `${selectedIds.size}장을 선별(Pick) 표시했습니다.`,
              )
            }
            style={styles.batchBtn}
          >
            <Flag size={16} color={colors.positive} />
            <Text style={[styles.batchLabel, { color: colors.text }]}>선별</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={openMetadataEditor} style={styles.batchBtn}>
            <Pencil size={16} color={colors.text} />
            <Text style={[styles.batchLabel, { color: colors.text }]}>정보 수정</Text>
          </Pressable>
          <Pressable onPress={() => setAlbumModalOpen(true)} style={styles.batchBtn}>
            <FolderPlus size={16} color={colors.text} />
            <Text style={[styles.batchLabel, { color: colors.text }]}>앨범</Text>
          </Pressable>
        </View>
      ) : null}

      {editing && canCurate && selectedIds.size > 0 && (
        <MetadataEditor ids={Array.from(selectedIds)} onClose={() => setEditing(false)}
          onSaved={(count) => {
            setEditing(false)
            setSelectedIds(new Set())
            setSelectionMode(false)
            for (const key of ['mobile-timeline', 'mobile-media-detail', 'mobile-buckets', 'mobile-map-clusters']) {
              void queryClient.invalidateQueries({ queryKey: [key] })
            }
            Alert.alert('저장 완료', `${count}개 항목의 정보를 수정했습니다.`)
          }} />
      )}

      {/* Year Quick Jump Modal */}
      <Modal visible={yearModalOpen} transparent animationType="fade" onRequestClose={() => setYearModalOpen(false)}>
        <Pressable style={[styles.modalScrim, { backgroundColor: colors.scrim }]} onPress={() => setYearModalOpen(false)}>
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
            <Text style={[styles.modalTitle, { color: colors.text }]}>연도별 바로가기</Text>
            <ScrollView style={{ maxHeight: 320 }}>
              <Pressable
                onPress={() => {
                  setSelectedYear(undefined)
                  setSelectedMonth(undefined)
                  setYearModalOpen(false)
                }}
                style={[styles.yearRow, { borderBottomColor: colors.border }]}
              >
                <Text style={[styles.yearLabel, { color: !selectedYear ? colors.accent : colors.text }]}>전체 연도</Text>
                <Text style={[styles.yearCount, TABULAR_NUMS, { color: colors.textMuted }]}>{totalCount}</Text>
              </Pressable>
              {years.map(([yr, cnt]) => (
                <Pressable
                  key={yr}
                  onPress={() => {
                    setSelectedYear(yr)
                    setSelectedMonth(undefined)
                    setYearModalOpen(false)
                  }}
                  style={[styles.yearRow, { borderBottomColor: colors.border }]}
                >
                  <Text style={[styles.yearLabel, TABULAR_NUMS, { color: selectedYear === yr ? colors.accent : colors.text }]}>
                    {yr}년
                  </Text>
                  <Text style={[styles.yearCount, TABULAR_NUMS, { color: colors.textMuted }]}>
                    {cnt.toLocaleString('ko-KR')}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>

      {/* Save to Album Modal */}
      <Modal visible={albumModalOpen} transparent animationType="fade" onRequestClose={() => setAlbumModalOpen(false)}>
        <Pressable style={[styles.modalScrim, { backgroundColor: colors.scrim }]} onPress={() => setAlbumModalOpen(false)}>
          <Pressable style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
            <Text style={[styles.modalTitle, { color: colors.text }]}>앨범에 저장</Text>
            <View style={styles.inlineRow}>
              <TextInput
                value={newAlbumName}
                onChangeText={setNewAlbumName}
                placeholder="새 앨범 이름"
                placeholderTextColor={colors.textMuted}
                style={[
                  styles.modalInput,
                  { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.text },
                ]}
              />
              <Pressable onPress={handleSaveToNewAlbum} style={[styles.modalBtn, { backgroundColor: colors.text }]}>
                <Text style={[styles.modalBtnText, { color: colors.bg }]}>생성</Text>
              </Pressable>
            </View>
            <ScrollView style={{ maxHeight: 220 }}>
              {(albumsQuery.data?.albums ?? []).map((alb) => (
                <Pressable
                  key={alb.id}
                  onPress={() => void handleAppendToAlbum(alb.id, alb.name)}
                  style={[styles.yearRow, { borderBottomColor: colors.border }]}
                >
                  <Text style={[styles.yearLabel, { color: colors.text }]}>{alb.name}</Text>
                  <Text style={[styles.yearCount, TABULAR_NUMS, { color: colors.textMuted }]}>
                    {alb.media_count}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Save Smart Category Modal */}
      <Modal visible={smartModalOpen} transparent animationType="fade" onRequestClose={() => setSmartModalOpen(false)}>
        <Pressable style={[styles.modalScrim, { backgroundColor: colors.scrim }]} onPress={() => setSmartModalOpen(false)}>
          <Pressable style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
            <View style={styles.inlineRow}>
              <Layers size={16} color={colors.text} />
              <Text style={[styles.modalTitle, { color: colors.text }]}>스마트 필터 저장</Text>
            </View>
            <TextInput
              value={smartName}
              onChangeText={setSmartName}
              placeholder="예: 2025년 즐겨찾기 RAW"
              placeholderTextColor={colors.textMuted}
              style={[
                styles.modalInput,
                { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.text },
              ]}
            />
            <Pressable onPress={handleSaveSmartCategory} style={[styles.modalBtn, { backgroundColor: colors.text }]}>
              <Text style={[styles.modalBtnText, { color: colors.bg }]}>저장</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterBarWrap: {
    flexGrow: 0,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterBar: {
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.sm,
    gap: SPACING.sm,
    alignItems: 'center',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerLoader: {
    paddingVertical: 20,
    alignItems: 'center',
  },
  batchBar: {
    position: 'absolute',
    bottom: 14,
    left: 16,
    right: 16,
    borderRadius: RADII.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  batchBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minHeight: 44,
  },
  batchLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  modalScrim: {
    flex: 1,
    justifyContent: 'center',
    padding: SPACING.xl,
  },
  modalCard: {
    borderRadius: RADII.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: SPACING.lg,
    gap: SPACING.md,
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  yearRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  yearLabel: {
    fontSize: 14,
    fontWeight: '500',
  },
  yearCount: {
    fontSize: 13,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
  },
  modalInput: {
    flex: 1,
    borderRadius: RADII.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  modalBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: RADII.md,
    alignItems: 'center',
  },
  modalBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  backupStatusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 14,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  backupStatusText: { fontSize: 12, fontWeight: '600' },
  backupStatusSub: { fontSize: 11, marginTop: 1 },
  jumpBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 14,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: RADII.pill,
    borderWidth: 1,
  },
  jumpBannerText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
  },
  jumpBannerReset: {
    fontSize: 12,
    fontWeight: '700',
  },
})
