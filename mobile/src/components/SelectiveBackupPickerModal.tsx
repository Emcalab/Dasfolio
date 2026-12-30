import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native'
import { Image } from 'expo-image'
import * as MediaLibrary from 'expo-media-library/legacy'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Check, CloudCheck, FolderSync, Images, Video, X } from 'lucide-react-native'
import { FilterPill } from '@/components/MinimalPrimitives'
import {
  type PickerMediaFilter,
  filterPickerAssets,
  formatSelectionSummary,
  selectAllUnbackedAssets,
  toggleAssetSelection,
} from '@/backup/selectiveBackup'
import { useTheme } from '@/theme/ThemeProvider'
import { RADII, TABULAR_NUMS } from '@/theme/tokens'

const PAGE_SIZE = 90
const GRID_GAP = 3

function formatDuration(sec?: number): string {
  if (!sec || sec <= 0) return ''
  const s = Math.round(sec)
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${m}:${rem.toString().padStart(2, '0')}`
}

export interface SelectiveBackupPickerModalProps {
  visible: boolean
  preserveSelectionOnReopen?: boolean
  destinationLabel: string | null
  onChangeDestination: () => void
  getBackedUpAssetIds: (assets: MediaLibrary.Asset[]) => Promise<Set<string>>
  onClose: () => void
  onConfirm: (assets: MediaLibrary.Asset[]) => void
}

export function SelectiveBackupPickerModal({
  visible,
  preserveSelectionOnReopen = false,
  destinationLabel,
  onChangeDestination,
  getBackedUpAssetIds,
  onClose,
  onConfirm,
}: SelectiveBackupPickerModalProps) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const { width: screenWidth } = useWindowDimensions()

  const [albums, setAlbums] = useState<MediaLibrary.Album[]>([])
  const [selectedAlbumId, setSelectedAlbumId] = useState<string | null>(null)
  const [mediaFilter, setMediaFilter] = useState<PickerMediaFilter>('all')
  const [onlyUnbacked, setOnlyUnbacked] = useState(false)

  const [assets, setAssets] = useState<MediaLibrary.Asset[]>([])
  const [backedUpIds, setBackedUpIds] = useState<Set<string>>(() => new Set())
  const [selectedMap, setSelectedMap] = useState<Map<string, MediaLibrary.Asset>>(() => new Map())

  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasNextPage, setHasNextPage] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const endCursorRef = useRef<string | undefined>(undefined)
  const loadGenRef = useRef(0)

  const tileSize = useMemo(() => {
    const usable = Math.max(240, screenWidth - insets.left - insets.right - GRID_GAP * 2)
    return Math.floor(usable / 3)
  }, [screenWidth, insets.left, insets.right])

  const loadPage = useCallback(
    async (opts: { reset: boolean; albumId: string | null; filter: PickerMediaFilter }) => {
      const gen = opts.reset ? ++loadGenRef.current : loadGenRef.current
      if (opts.reset) {
        setLoading(true)
        setError(null)
        endCursorRef.current = undefined
      } else {
        setLoadingMore(true)
      }

      try {
        const mediaTypes: MediaLibrary.MediaTypeValue[] =
          opts.filter === 'photo'
            ? ['photo']
            : opts.filter === 'video'
              ? ['video']
              : ['photo', 'video']

        const page = await MediaLibrary.getAssetsAsync({
          first: PAGE_SIZE,
          after: opts.reset ? undefined : endCursorRef.current,
          album: opts.albumId ?? undefined,
          mediaType: mediaTypes,
          sortBy: ['creationTime'],
        })

        if (gen !== loadGenRef.current) return

        endCursorRef.current = page.endCursor
        setHasNextPage(page.hasNextPage)
        setAssets((prev) => {
          if (opts.reset) return page.assets
          const seen = new Set(prev.map((a) => a.id))
          const next = [...prev]
          for (const item of page.assets) {
            if (!seen.has(item.id)) {
              seen.add(item.id)
              next.push(item)
            }
          }
          return next
        })

        if (page.assets.length > 0) {
          const backed = await getBackedUpAssetIds(page.assets)
          if (gen !== loadGenRef.current) return
          setBackedUpIds((prev) => {
            const next = opts.reset ? new Set<string>() : new Set(prev)
            for (const id of backed) next.add(id)
            return next
          })
        } else if (opts.reset) {
          setBackedUpIds(new Set())
        }
      } catch (err) {
        if (gen !== loadGenRef.current) return
        setError(err instanceof Error ? err.message : '기기 사진 목록을 불러오지 못했습니다.')
      } finally {
        if (gen === loadGenRef.current) {
          setLoading(false)
          setLoadingMore(false)
        }
      }
    },
    [getBackedUpAssetIds],
  )

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    if (!preserveSelectionOnReopen) {
      setSelectedMap(new Map())
      setSelectedAlbumId(null)
      setMediaFilter('all')
      setOnlyUnbacked(false)
    }

    void (async () => {
      try {
        const list = await MediaLibrary.getAlbumsAsync({ includeSmartAlbums: true })
        if (cancelled) return
        const filtered = list
          .filter((a) => a.assetCount > 0)
          .sort((a, b) => b.assetCount - a.assetCount)
          .slice(0, 20)
        setAlbums(filtered)
      } catch {
        if (!cancelled) setAlbums([])
      }
    })()

    if (!preserveSelectionOnReopen || assets.length === 0) {
      void loadPage({ reset: true, albumId: null, filter: 'all' })
    }
    return () => {
      cancelled = true
      loadGenRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, preserveSelectionOnReopen, loadPage])

  const handleSelectAlbum = (albumId: string | null) => {
    setSelectedAlbumId(albumId)
    void loadPage({ reset: true, albumId, filter: mediaFilter })
  }

  const handleSelectFilter = (nextFilter: PickerMediaFilter) => {
    setMediaFilter(nextFilter)
    void loadPage({ reset: true, albumId: selectedAlbumId, filter: nextFilter })
  }

  const handleLoadMore = () => {
    if (loading || loadingMore || !hasNextPage) return
    void loadPage({ reset: false, albumId: selectedAlbumId, filter: mediaFilter })
  }

  const visibleAssets = useMemo(
    () => filterPickerAssets(assets, mediaFilter, onlyUnbacked, backedUpIds),
    [assets, mediaFilter, onlyUnbacked, backedUpIds],
  )

  const selectedList = useMemo(() => Array.from(selectedMap.values()), [selectedMap])

  const handleToggleItem = useCallback((asset: MediaLibrary.Asset) => {
    setSelectedMap((prev) => toggleAssetSelection(prev, asset))
  }, [])

  const handleSelectVisibleUnbacked = () => {
    setSelectedMap((prev) => selectAllUnbackedAssets(prev, visibleAssets, backedUpIds))
  }

  const renderTile = useCallback(
    ({ item }: { item: MediaLibrary.Asset }) => {
      const isSelected = selectedMap.has(item.id)
      const isBackedUp = backedUpIds.has(item.id)
      const isVideo = item.mediaType === 'video' || (item.duration ?? 0) > 0

      return (
        <Pressable
          onPress={() => handleToggleItem(item)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: isSelected }}
          accessibilityLabel={item.filename}
          style={[
            styles.tile,
            {
              width: tileSize,
              height: tileSize,
              backgroundColor: colors.surfaceElevated,
            },
          ]}
        >
          <Image
            source={{ uri: item.uri }}
            style={styles.tileImage}
            contentFit="cover"
            recyclingKey={item.id}
            transition={100}
          />

          {isSelected ? (
            <View style={[styles.selectedOverlay, { borderColor: colors.accent }]} />
          ) : null}

          <View
            style={[
              styles.checkCircle,
              isSelected
                ? { backgroundColor: colors.accent, borderColor: colors.accent }
                : { backgroundColor: 'rgba(0,0,0,0.42)', borderColor: 'rgba(255,255,255,0.85)' },
            ]}
          >
            {isSelected ? <Check size={13} color="#FFFFFF" strokeWidth={2.75} /> : null}
          </View>

          {isBackedUp ? (
            <View style={styles.backedBadge}>
              <CloudCheck size={12} color="#30D158" />
            </View>
          ) : null}

          {isVideo ? (
            <View style={styles.videoBadge}>
              <Video size={10} color="#FFFFFF" />
              <Text style={[styles.videoBadgeText, TABULAR_NUMS]}>
                {formatDuration(item.duration)}
              </Text>
            </View>
          ) : null}
        </Pressable>
      )
    },
    [selectedMap, backedUpIds, tileSize, colors.surfaceElevated, colors.accent, handleToggleItem],
  )

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.container,
          {
            backgroundColor: colors.bg,
            paddingTop: Math.max(12, insets.top),
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}
      >
        {/* Header */}
        <View style={[styles.header, { borderBottomColor: colors.border }]}>
          <View style={styles.headerLeft}>
            <Images size={18} color={colors.accent} />
            <Text style={[styles.headerTitle, { color: colors.text }]}>선택 사진 백업</Text>
          </View>
          <Pressable
            onPress={onClose}
            hitSlop={10}
            accessibilityLabel="닫기"
            style={[styles.closeBtn, { backgroundColor: colors.surfaceElevated }]}
          >
            <X size={16} color={colors.text} />
          </Pressable>
        </View>

        {/* Destination Folder Banner */}
        <Pressable
          onPress={onChangeDestination}
          style={[
            styles.destBanner,
            { backgroundColor: colors.surface, borderBottomColor: colors.border },
          ]}
        >
          <View style={styles.destBannerLeft}>
            <FolderSync size={14} color={colors.textSecondary} />
            <Text style={[styles.destText, { color: colors.textSecondary }]} numberOfLines={1}>
              {destinationLabel
                ? `백업 폴더: ${destinationLabel}`
                : '백업 대상 DAS 폴더를 먼저 지정해 주세요'}
            </Text>
          </View>
          <Text style={[styles.destAction, { color: colors.accent }]}>
            {destinationLabel ? '폴더 변경' : '폴더 선택'}
          </Text>
        </Pressable>

        {/* Media Filter + Unbacked Toggle */}
        <View style={[styles.filterBar, { borderBottomColor: colors.border }]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.pillRow}
          >
            <FilterPill
              label="전체"
              active={mediaFilter === 'all'}
              onPress={() => handleSelectFilter('all')}
            />
            <FilterPill
              label="사진"
              active={mediaFilter === 'photo'}
              onPress={() => handleSelectFilter('photo')}
            />
            <FilterPill
              label="동영상"
              active={mediaFilter === 'video'}
              onPress={() => handleSelectFilter('video')}
            />
            <FilterPill
              label="미백업만"
              active={onlyUnbacked}
              onPress={() => setOnlyUnbacked((v) => !v)}
            />
            {visibleAssets.length > 0 ? (
              <FilterPill
                label="미백업 모두 선택"
                onPress={handleSelectVisibleUnbacked}
              />
            ) : null}
          </ScrollView>

          {albums.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.albumRow}
            >
              <Pressable
                onPress={() => handleSelectAlbum(null)}
                style={[
                  styles.albumChip,
                  {
                    backgroundColor:
                      selectedAlbumId === null ? colors.surfaceElevated : 'transparent',
                    borderColor: selectedAlbumId === null ? colors.borderStrong : colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.albumChipText,
                    { color: selectedAlbumId === null ? colors.text : colors.textSecondary },
                  ]}
                >
                  전체 항목
                </Text>
              </Pressable>
              {albums.map((alb) => {
                const active = selectedAlbumId === alb.id
                return (
                  <Pressable
                    key={alb.id}
                    onPress={() => handleSelectAlbum(alb.id)}
                    style={[
                      styles.albumChip,
                      {
                        backgroundColor: active ? colors.surfaceElevated : 'transparent',
                        borderColor: active ? colors.borderStrong : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.albumChipText,
                        { color: active ? colors.text : colors.textSecondary },
                      ]}
                      numberOfLines={1}
                    >
                      {alb.title} ({alb.assetCount})
                    </Text>
                  </Pressable>
                )
              })}
            </ScrollView>
          ) : null}
        </View>

        {/* Grid */}
        {loading ? (
          <View style={styles.centerBox}>
            <ActivityIndicator color={colors.accent} />
            <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
              기기 사진 불러오는 중...
            </Text>
          </View>
        ) : error ? (
          <View style={styles.centerBox}>
            <Text style={[styles.emptyText, { color: colors.danger }]}>{error}</Text>
          </View>
        ) : visibleAssets.length === 0 ? (
          <View style={styles.centerBox}>
            <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
              {onlyUnbacked
                ? hasNextPage
                  ? '현재 불러온 항목은 모두 백업되어 있습니다.'
                  : '표시할 미백업 사진이 없습니다.'
                : '선택할 수 있는 사진 또는 동영상이 없습니다.'}
            </Text>
            {onlyUnbacked && hasNextPage ? (
              <FilterPill
                label={loadingMore ? '불러오는 중...' : '이전 사진 더 불러오기'}
                active={!loadingMore}
                onPress={handleLoadMore}
              />
            ) : null}
          </View>
        ) : (
          <FlatList
            data={visibleAssets}
            keyExtractor={(item) => item.id}
            numColumns={3}
            renderItem={renderTile}
            columnWrapperStyle={styles.gridRow}
            contentContainerStyle={styles.gridContent}
            onEndReached={handleLoadMore}
            onEndReachedThreshold={0.5}
            ListFooterComponent={
              loadingMore ? (
                <View style={styles.footerLoader}>
                  <ActivityIndicator size="small" color={colors.textMuted} />
                </View>
              ) : undefined
            }
          />
        )}

        {/* Sticky Bottom Action Bar */}
        <View
          style={[
            styles.bottomBar,
            {
              backgroundColor: colors.surface,
              borderTopColor: colors.borderStrong,
              paddingBottom: Math.max(14, insets.bottom + 8),
            },
          ]}
        >
          <View style={styles.bottomInfo}>
            <Text style={[styles.selectionSummary, TABULAR_NUMS, { color: colors.text }]}>
              {formatSelectionSummary(selectedList)}
            </Text>
            {selectedList.length > 0 ? (
              <Pressable onPress={() => setSelectedMap(new Map())} hitSlop={8}>
                <Text style={[styles.clearText, { color: colors.textSecondary }]}>선택 해제</Text>
              </Pressable>
            ) : (
              <Text style={[styles.hintText, { color: colors.textMuted }]}>
                원하는 사진만 골라 DAS에 업로드합니다
              </Text>
            )}
          </View>

          <Pressable
            disabled={selectedList.length === 0}
            onPress={() => onConfirm(selectedList)}
            style={[
              styles.confirmBtn,
              {
                backgroundColor: selectedList.length > 0 ? colors.accent : colors.surfaceElevated,
                opacity: selectedList.length > 0 ? 1 : 0.55,
              },
            ]}
          >
            <Text
              style={[
                styles.confirmBtnText,
                TABULAR_NUMS,
                { color: selectedList.length > 0 ? '#FFFFFF' : colors.textMuted },
              ]}
            >
              {selectedList.length > 0
                ? `선택한 ${selectedList.length.toLocaleString()}건 백업하기`
                : '사진을 선택하세요'}
            </Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  destBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  destBannerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  destText: {
    fontSize: 12.5,
    flex: 1,
  },
  destAction: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  filterBar: {
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pillRow: {
    paddingHorizontal: 14,
    gap: 6,
  },
  albumRow: {
    paddingHorizontal: 14,
    gap: 6,
  },
  albumChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: RADII.pill,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 180,
  },
  albumChipText: {
    fontSize: 12,
    fontWeight: '500',
  },
  gridContent: {
    paddingTop: GRID_GAP,
    paddingBottom: 20,
    gap: GRID_GAP,
  },
  gridRow: {
    gap: GRID_GAP,
  },
  tile: {
    position: 'relative',
    overflow: 'hidden',
  },
  tileImage: {
    width: '100%',
    height: '100%',
  },
  selectedOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderWidth: 2.5,
    backgroundColor: 'rgba(10, 132, 255, 0.16)',
  },
  checkCircle: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backedBadge: {
    position: 'absolute',
    bottom: 6,
    left: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: 'rgba(0,0,0,0.62)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoBadge: {
    position: 'absolute',
    bottom: 6,
    right: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
    backgroundColor: 'rgba(0,0,0,0.68)',
  },
  videoBadgeText: {
    color: '#FFFFFF',
    fontSize: 10.5,
    fontWeight: '600',
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 24,
  },
  emptyText: {
    fontSize: 13.5,
    textAlign: 'center',
  },
  footerLoader: {
    paddingVertical: 16,
  },
  bottomBar: {
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  bottomInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  selectionSummary: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  clearText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  hintText: {
    fontSize: 12,
  },
  confirmBtn: {
    height: 44,
    borderRadius: RADII.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmBtnText: {
    fontSize: 14.5,
    fontWeight: '700',
  },
})
