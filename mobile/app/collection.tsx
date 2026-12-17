import React, { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, Text, View, useWindowDimensions } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { router } from 'expo-router'
import { FlashList } from '@shopify/flash-list'
import type { MobileFilter, MobileMediaPage } from '@contracts/types'
import { mobileApi } from '@/api/client'
import { MediaTile } from '@/components/MediaTile'
import { EmptyState, FilterPill, ScreenHeader } from '@/components/MinimalPrimitives'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'

async function loadPage(filter: MobileFilter, semantic: boolean, offset: number) {
  if (!semantic || !filter.q) return mobileApi.queryMedia(filter, 120, offset)

  // Apply filters and group before top-k so copies cannot crowd out other results.
  return mobileApi.semanticSearch(filter.q, 200, filter)
}

export function MediaGrid({ filter, semantic = false }: { filter: MobileFilter; semantic?: boolean }) {
  const { colors } = useTheme()
  const { width } = useWindowDimensions()
  const setIds = useViewerStore(s => s.setIds)
  const [page, setPage] = useState<MobileMediaPage>({ items: [], total: 0 })
  const [busy, setBusy] = useState<'refresh' | 'more' | null>('refresh')
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const loading = useRef(false)

  const fetchPage = useCallback(async (offset = 0) => {
    if (offset && loading.current) return
    const id = ++generation.current
    loading.current = true
    setBusy(offset ? 'more' : 'refresh')
    setFailed(false)
    try {
      const next = await loadPage(filter, semantic, offset)
      if (generation.current !== id) return
      setPage(prev => offset ? {
        items: prev.items.concat(next.items),
        total: next.items.length ? next.total : offset,
      } : next)
    } catch {
      if (generation.current === id) setFailed(true)
    } finally {
      if (generation.current === id) {
        loading.current = false
        setBusy(null)
      }
    }
  }, [filter, semantic])

  React.useEffect(() => {
    void fetchPage()
    return () => { generation.current++ }
  }, [fetchPage])

  return <FlashList
    data={page.items}
    numColumns={3}
    keyboardShouldPersistTaps="handled"
    keyExtractor={item => String(item.id)}
    refreshing={busy === 'refresh'}
    onRefresh={() => fetchPage()}
    onEndReached={() => {
      if (!failed && page.items.length < page.total) void fetchPage(page.items.length)
    }}
    ListHeaderComponent={page.items.length ? (
      <Text style={[TABULAR_NUMS, { color: colors.textSecondary, margin: 12 }]}>
        {page.total.toLocaleString()}개{semantic && filter.q ? ' · AI 상위 200개 내 검색' : ''}
      </Text>
    ) : null}
    ListEmptyComponent={!busy && !failed ? <EmptyState title="미디어가 없습니다" /> : null}
    ListFooterComponent={failed ? (
      <EmptyState title="미디어를 불러오지 못했습니다" actionLabel="다시 시도" onAction={() => fetchPage()} />
    ) : busy === 'more' ? <ActivityIndicator color={colors.text} style={{ margin: 16 }} /> : null}
    renderItem={({ item }) => (
      <View style={{ margin: 1 }}>
        <MediaTile item={item} size={width / 3 - 2} onPress={() => {
          setIds(page.items.map(media => media.id))
          router.push(`/viewer/${item.id}`)
        }} />
      </View>
    )}
  />
}

export default function Collection() {
  const { colors } = useTheme()
  const { collectionTitle, collectionFilter } = useViewerStore()
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>(
    collectionFilter.sort === 'oldest' ? 'oldest' : 'newest',
  )
  const effectiveFilter = React.useMemo<MobileFilter>(
    () => ({ ...collectionFilter, sort: sortOrder }),
    [collectionFilter, sortOrder],
  )
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader
        title={collectionTitle || '컬렉션'}
        right={
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <FilterPill
              label={sortOrder === 'oldest' ? '오래된순 ↑' : '최신순 ↓'}
              active={sortOrder === 'oldest'}
              onPress={() => setSortOrder((prev) => (prev === 'newest' ? 'oldest' : 'newest'))}
            />
            <Pressable hitSlop={12} onPress={() => router.back()}>
              <Text style={{ color: colors.text }}>뒤로</Text>
            </Pressable>
          </View>
        }
      />
      <MediaGrid key={JSON.stringify(effectiveFilter)} filter={effectiveFilter} />
    </SafeAreaView>
  )
}
