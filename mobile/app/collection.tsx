import { LinkAlbum } from '@/components/LinkAlbum'
import React, { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native'
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'
import { router } from 'expo-router'
import { FlashList } from '@shopify/flash-list'
import { Image } from 'expo-image'
import { Folder } from 'lucide-react-native'
import {
  parseMediaTypes,
  toggleMediaType,
  type MobileDirectoryItem,
  type MobileFilter,
  type MobileMediaItem,
  type MobileMediaPage,
  type MobileTimelineBucket,
  type MobileWorkspaceMode,
} from '@contracts/types'
import { buildMediaImageSource, mobileApi } from '@/api/client'
import { MediaTile } from '@/components/MediaTile'
import { EmptyState, FilterPill, ScreenHeader } from '@/components/MinimalPrimitives'
import { TimelineDateScrubber } from '@/components/TimelineDateScrubber'
import type { ScrubberStop } from '@/utils/timelineScrubber'
import { getAlbumCardMetrics, nextAlbumColumns, normalizeAlbumColumns } from '@/utils/albumGrid'
import { useBackupBadgeStore } from '@/store/backupBadgeStore'
import { useBackupStore } from '@/store/backupStore'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'

async function loadPage(
  filter: MobileFilter,
  semantic: boolean,
  offset: number,
  signal?: AbortSignal,
  workspace: MobileWorkspaceMode = 'shared',
) {
  if (!semantic || !filter.q) return mobileApi.queryMedia(filter, 120, offset, true, signal, workspace)

  // Apply filters and group before top-k so copies cannot crowd out other results.
  return mobileApi.semanticSearch(filter.q, 200, filter, signal, workspace)
}

export const MediaGrid = React.memo(function MediaGrid({
  filter,
  semantic = false,
  workspace = 'shared',
  onLoadingChange,
}: {
  filter: MobileFilter
  semantic?: boolean
  workspace?: MobileWorkspaceMode
  onLoadingChange?: (loading: boolean) => void
}) {
  const { colors } = useTheme()
  const { width } = useWindowDimensions()
  const setIds = useViewerStore(s => s.setIds)
  const isOwner = useSessionStore(s => s.meta?.preset === 'owner')
  const showBackupBadge = useBackupStore(s => s.prefs.showBackedUpBadge)
  const resolvePageBadges = useBackupStore(s => s.resolvePageBadges)
  const badgeRevision = useBackupBadgeStore(s => s.revision)
  const [page, setPage] = useState<MobileMediaPage>({ items: [], total: 0 })
  const [busy, setBusy] = useState<'refresh' | 'more' | null>('refresh')
  const [failed, setFailed] = useState(false)
  const [buckets, setBuckets] = useState<MobileTimelineBucket[]>([])
  const [jumpTarget, setJumpTarget] = useState<{ year: number; month: number; label: string } | null>(null)
  const [visibleDate, setVisibleDate] = useState<string | null>(null)
  const listRef = useRef<any>(null)
  const viewabilityConfigRef = useRef({ itemVisiblePercentThreshold: 20 })
  const onViewableItemsChangedRef = useRef(
    ({ viewableItems }: { viewableItems: Array<{ item?: MobileMediaItem }> }) => {
      const first = viewableItems.find((v) => v.item?.captured_at)?.item?.captured_at
      if (first) setVisibleDate(first)
    },
  )
  const generation = useRef(0)
  const loading = useRef(false)
  const abortRef = useRef<AbortController | null>(null)

  React.useEffect(() => {
    setJumpTarget(null)
    setVisibleDate(null)
    if (semantic && filter.q) {
      setBuckets([])
      return
    }
    let active = true
    mobileApi
      .getTimelineBuckets(filter, workspace)
      .then((res) => {
        if (active) setBuckets(res.buckets)
      })
      .catch(() => {
        if (active) setBuckets([])
      })
    return () => {
      active = false
    }
  }, [filter, semantic, workspace])

  const effectiveQueryFilter = React.useMemo<MobileFilter>(() => {
    if (!jumpTarget) return filter
    return {
      ...filter,
      year: undefined,
      month: undefined,
      start_year: jumpTarget.year,
      start_month: jumpTarget.month,
    }
  }, [filter, jumpTarget])

  const fetchPage = useCallback(async (offset = 0) => {
    if (offset && loading.current) return
    if (!offset) {
      abortRef.current?.abort()
    }
    const controller = new AbortController()
    abortRef.current = controller
    const id = ++generation.current
    loading.current = true
    setBusy(offset ? 'more' : 'refresh')
    setFailed(false)
    try {
      const next = await loadPage(effectiveQueryFilter, semantic, offset, controller.signal, workspace)
      if (generation.current !== id || controller.signal.aborted) return
      setPage(prev => offset ? {
        items: prev.items.concat(next.items),
        total: next.items.length ? next.total : offset,
      } : next)
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return
      if (generation.current === id) setFailed(true)
    } finally {
      if (generation.current === id) {
        loading.current = false
        setBusy(null)
      }
    }
  }, [effectiveQueryFilter, semantic, workspace])

  const handleScrubberJump = useCallback((stop: ScrubberStop, isFirstStop: boolean) => {
    if (isFirstStop) {
      setJumpTarget(null)
      setVisibleDate(null)
    } else {
      setJumpTarget({ year: stop.year, month: stop.month, label: stop.label })
      setVisibleDate(`${stop.year}-${String(stop.month).padStart(2, '0')}-01`)
    }
    listRef.current?.scrollToOffset?.({ offset: 0, animated: false })
  }, [])

  React.useEffect(() => {
    onLoadingChange?.(busy === 'refresh')
  }, [busy, onLoadingChange])

  React.useEffect(() => {
    if (isOwner && showBackupBadge && page.items.length > 0) {
      void resolvePageBadges(page.items)
    }
  }, [isOwner, showBackupBadge, page.items, badgeRevision, resolvePageBadges])

  React.useEffect(() => {
    const request = generation
    const timer = setTimeout(() => { void fetchPage() }, 0)
    return () => {
      clearTimeout(timer)
      abortRef.current?.abort()
      request.current++
    }
  }, [fetchPage])

  const tileSize = width / 3 - 2
  const renderItem = useCallback(
    ({ item }: { item: MobileMediaPage['items'][number] }) => (
      <View style={{ margin: 1 }}>
        <MediaTile
          item={item}
          size={tileSize}
          workspace={workspace}
          onPress={() => {
            setIds(page.items.map(media => media.id), workspace)
            router.push(`/viewer/${item.id}`)
          }}
        />
      </View>
    ),
    [page.items, setIds, tileSize, workspace],
  )

  return (
    <View style={{ flex: 1, position: 'relative' }}>
      <FlashList
        ref={listRef}
        data={page.items}
        numColumns={3}
        keyboardShouldPersistTaps="handled"
        keyExtractor={item => String(item.id)}
        viewabilityConfig={viewabilityConfigRef.current}
        onViewableItemsChanged={onViewableItemsChangedRef.current}
        refreshing={busy === 'refresh'}
        onRefresh={() => fetchPage()}
        onEndReached={() => {
          if (!failed && page.items.length < page.total) void fetchPage(page.items.length)
        }}
        ListHeaderComponent={page.items.length ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', margin: 12 }}>
            <Text style={[TABULAR_NUMS, { color: colors.textSecondary }]}>
              {page.total.toLocaleString()}개{semantic && filter.q ? ' · AI 상위 200개 내 검색' : ''}
            </Text>
            {jumpTarget ? (
              <Pressable
                onPress={() => {
                  setJumpTarget(null)
                  setVisibleDate(null)
                  listRef.current?.scrollToOffset?.({ offset: 0, animated: false })
                }}
                hitSlop={8}
              >
                <Text style={[TABULAR_NUMS, { color: colors.accent, fontSize: 12, fontWeight: '600' }]}>
                  {jumpTarget.label}부터 · 맨 위로
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        ListEmptyComponent={!busy && !failed ? <EmptyState title="미디어가 없습니다" /> : null}
        ListFooterComponent={failed ? (
          <EmptyState title="미디어를 불러오지 못했습니다" actionLabel="다시 시도" onAction={() => fetchPage()} />
        ) : busy === 'more' ? <ActivityIndicator color={colors.text} style={{ margin: 16 }} /> : null}
        renderItem={renderItem}
      />
      {!(semantic && filter.q) && buckets.length >= 2 ? (
        <TimelineDateScrubber
          buckets={buckets}
          activeDate={visibleDate ?? page.items[0]?.captured_at ?? null}
          onJump={handleScrubberJump}
        />
      ) : null}
    </View>
  )
})

const COLLECTION_MEDIA_TYPES = [
  ['전체', undefined],
  ['사진', 'photo'],
  ['RAW', 'raw'],
  ['동영상', 'video'],
] as const

export default function Collection() {
  const { colors } = useTheme()
  const { width } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const { collectionTitle, collectionFilter, collectionWorkspace } = useViewerStore()
  const canBrowseFolders = useSessionStore((s) => s.hasScope('search:folders'))
  const prefs = useSessionStore((s) => s.prefs)
  const updatePrefs = useSessionStore((s) => s.updatePrefs)
  const albumColumns = normalizeAlbumColumns(prefs.albumColumns)
  const folderCardMetrics = React.useMemo(
    () => getAlbumCardMetrics(albumColumns, width - insets.left - insets.right, 16),
    [albumColumns, width, insets.left, insets.right],
  )
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>(
    collectionFilter.sort === 'oldest' ? 'oldest' : 'newest',
  )
  const [mediaType, setMediaType] = useState<string | undefined>(collectionFilter.media_type)
  const [innerView, setInnerView] = useState<'all' | 'folders'>('all')
  const [albumFolders, setAlbumFolders] = useState<MobileDirectoryItem[]>([])
  const [activeFolder, setActiveFolder] = useState<{
    storageId: number
    dirPath: string
    name: string
  } | null>(null)

  React.useEffect(() => {
    setMediaType(collectionFilter.media_type)
    setSortOrder(collectionFilter.sort === 'oldest' ? 'oldest' : 'newest')
    setInnerView('all')
    setActiveFolder(null)
  }, [collectionFilter])

  React.useEffect(() => {
    if (collectionFilter.album_id == null || !canBrowseFolders) {
      setAlbumFolders([])
      return
    }
    let active = true
    mobileApi
      .getDirectories(undefined, collectionFilter.album_id, collectionWorkspace)
      .then((res) => {
        if (active) setAlbumFolders(res.directories)
      })
      .catch(() => {
        if (active) setAlbumFolders([])
      })
    return () => {
      active = false
    }
  }, [collectionFilter.album_id, canBrowseFolders])

  const activeTypes = parseMediaTypes(mediaType)
  const effectiveFilter = React.useMemo<MobileFilter>(
    () => ({
      ...collectionFilter,
      ...(activeFolder
        ? { storage_id: activeFolder.storageId, dir_path: activeFolder.dirPath }
        : {}),
      media_type: mediaType,
      sort: sortOrder,
    }),
    [collectionFilter, activeFolder, mediaType, sortOrder],
  )
  const showingFolderCards =
    collectionFilter.album_id != null && innerView === 'folders' && activeFolder == null

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader
        title={activeFolder ? `${collectionTitle || '앨범'} · ${activeFolder.name}` : collectionTitle || '컬렉션'}
        right={
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            {showingFolderCards ? (
              <FilterPill
                label={`${albumColumns}열`}
                onPress={() => void updatePrefs({ albumColumns: nextAlbumColumns(albumColumns) })}
              />
            ) : (
              <FilterPill
                label={sortOrder === 'oldest' ? '오래된순 ↑' : '최신순 ↓'}
                active={sortOrder === 'oldest'}
                onPress={() => setSortOrder((prev) => (prev === 'newest' ? 'oldest' : 'newest'))}
              />
            )}
            <Pressable
              hitSlop={12}
              onPress={() => {
                if (activeFolder) setActiveFolder(null)
                else router.back()
              }}
            >
              <Text style={{ color: colors.text }}>{activeFolder ? '폴더 목록' : '뒤로'}</Text>
            </Pressable>
          </View>
        }
      />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, flexShrink: 0 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 10, gap: 6, alignItems: 'center' }}
      >
        {collectionFilter.album_id != null && albumFolders.length > 0 && (
          <>
            <FilterPill
              label="전체 보기"
              active={innerView === 'all'}
              onPress={() => {
                setInnerView('all')
                setActiveFolder(null)
              }}
            />
            <FilterPill
              label={`폴더별 보기 (${albumFolders.length})`}
              active={innerView === 'folders'}
              onPress={() => {
                setInnerView('folders')
                setActiveFolder(null)
              }}
            />
          </>
        )}
        {!showingFolderCards &&
          COLLECTION_MEDIA_TYPES.map(([label, mt]) => {
            const active = mt === undefined ? activeTypes.length === 0 : activeTypes.includes(mt)
            return (
              <FilterPill
                key={label}
                label={label}
                active={active}
                onPress={() => setMediaType((prev) => toggleMediaType(prev, mt))}
              />
            )
          })}
        {!showingFolderCards && <LinkAlbum filter={effectiveFilter} title={collectionTitle || undefined} />}
      </ScrollView>
      {showingFolderCards ? (
        <ScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: 32 }}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: folderCardMetrics.gap }}>
            {albumFolders.map((dir) => {
              const clean = (dir.dir_path || '').replace(/^\/+|\/+$/g, '')
              const parts = clean ? clean.split('/').filter(Boolean) : []
              const folderName = parts.length > 0 ? parts[parts.length - 1] : '(최상단 루트)'
              const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : ''
              return (
                <View key={`af-${dir.storage_id}-${dir.dir_path}`} style={{ width: folderCardMetrics.cardWidth, gap: albumColumns === 4 ? 3 : 4 }}>
                  <Pressable
                    onPress={() =>
                      setActiveFolder({
                        storageId: dir.storage_id,
                        dirPath: dir.dir_path,
                        name: folderName,
                      })
                    }
                  >
                    {dir.cover_media_id ? (
                      <Image
                        source={buildMediaImageSource('thumb', dir.cover_media_id, undefined, collectionWorkspace, useSessionStore.getState().meta?.roleId)}
                        style={{
                          width: '100%',
                          aspectRatio: 1,
                          borderRadius: folderCardMetrics.borderRadius,
                          backgroundColor: colors.surfaceElevated,
                        }}
                      />
                    ) : (
                      <View
                        style={{
                          width: '100%',
                          aspectRatio: 1,
                          borderRadius: folderCardMetrics.borderRadius,
                          backgroundColor: colors.surfaceElevated,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Folder size={albumColumns === 4 ? 22 : 28} color={colors.textMuted} />
                      </View>
                    )}
                    <Text
                      numberOfLines={1}
                      style={[
                        TABULAR_NUMS,
                        {
                          color: colors.text,
                          marginTop: albumColumns === 4 ? 4 : 6,
                          fontSize: folderCardMetrics.titleFontSize,
                          fontWeight: '600',
                        },
                      ]}
                    >
                      {folderName}
                    </Text>
                    {parentPath && albumColumns <= 3 ? (
                      <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 10 }}>
                        {parentPath}
                      </Text>
                    ) : null}
                  </Pressable>
                  <Text style={[TABULAR_NUMS, { color: colors.textSecondary, fontSize: folderCardMetrics.metaFontSize }]}>
                    {dir.count.toLocaleString()}개
                  </Text>
                </View>
              )
            })}
          </View>
        </ScrollView>
      ) : (
        <MediaGrid filter={effectiveFilter} workspace={collectionWorkspace} />
      )}
    </SafeAreaView>
  )
}
