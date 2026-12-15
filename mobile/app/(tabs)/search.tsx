import React, { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { MobileFacetsPayload, MobileFilter, MobileTagItem } from '@contracts/types'
import { mobileApi } from '@/api/client'
import { FilterPill, ScreenHeader } from '@/components/MinimalPrimitives'
import { useSessionStore } from '@/store/sessionStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'
import { MediaGrid } from '../collection'

const types = [['전체', undefined], ['사진', 'photo'], ['RAW', 'raw'], ['동영상', 'video']] as const

export default function Search() {
  const { colors } = useTheme()
  const canSearch = useSessionStore(s => s.hasScope('ai:search'))
  const [ai, setAi] = useState(false)
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<MobileFilter>({ sort: 'newest' })
  const [options, setOptions] = useState<MobileFacetsPayload>()
  const [topTags, setTopTags] = useState<MobileTagItem[]>([])
  const filter = useMemo(() => ({ ...filters, q: query || undefined }), [filters, query])
  const semantic = canSearch && ai

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 350)
    return () => clearTimeout(timer)
  }, [text])

  useEffect(() => {
    mobileApi.getFacets().then(setOptions).catch(() => setOptions(undefined))
    mobileApi.listTags({ limit: 40 }).then((r) => setTopTags(r.tags)).catch(() => setTopTags([]))
  }, [])

  function pill<K extends keyof MobileFilter>(label: string, key: K, value: MobileFilter[K]) {
    const active = filters[key] === value
    return (
      <Pressable key={key + value} accessibilityRole="button" accessibilityState={{ selected: active }}
        onPress={() => setFilters(prev => ({ ...prev, [key]: active ? undefined : value }))}
        style={[styles.pill, { backgroundColor: active ? colors.text : colors.surfaceElevated,
          borderColor: active ? colors.text : colors.borderStrong }]}>
        <Text style={[TABULAR_NUMS, { color: active ? colors.bg : colors.textSecondary, fontSize: 12 }]}>
          {label}
        </Text>
      </Pressable>
    )
  }

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader title="검색" />
      <View style={{ padding: 16, paddingBottom: 10 }}>
        <View style={[styles.bar, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
          <TextInput value={text} onChangeText={setText} returnKeyType="search"
            onSubmitEditing={() => setQuery(text.trim())} clearButtonMode="while-editing"
            placeholder={semantic ? '장면을 설명해 주세요' : '파일명, 장소, 카메라 검색'}
            placeholderTextColor={colors.textSecondary} selectionColor={colors.text}
            style={[TABULAR_NUMS, { flex: 1, color: colors.text, fontSize: 16 }]} />
          {canSearch && <FilterPill label="AI 의미 검색" active={ai} onPress={() => setAi(!ai)} />}
        </View>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
        style={styles.strip} contentContainerStyle={styles.row}>
        <FilterPill
          label={filters.sort === 'oldest' ? '오래된순 ↑' : '최신순 ↓'}
          active={filters.sort === 'oldest'}
          onPress={() => setFilters((prev) => ({ ...prev, sort: prev.sort === 'oldest' ? 'newest' : 'oldest' }))}
        />
        {types.map(([label, type]) => pill(label, 'media_type', type))}
        {pill('즐겨찾기', 'favorite', true)}
        {pill('선별', 'pick_flag', 'pick')}
        {pill('★4+', 'min_rating', 4)}
        {pill('AI 위치', 'gps_source', 'ai_estimated')}
      </ScrollView>
      {options && <ScrollView horizontal showsHorizontalScrollIndicator={false}
        style={styles.strip} contentContainerStyle={styles.row} keyboardShouldPersistTaps="handled">
        {options.capture_year.map(({ value }) => pill(`${value}년`, 'year', Number(value)))}
        {options.place_country.slice(0, 12).map(({ value }) => pill(String(value), 'place_country', String(value)))}
        {options.camera_model.slice(0, 10).map(({ value }) => pill(String(value), 'camera_model', String(value)))}
      </ScrollView>}
      {topTags.length > 0 && <ScrollView horizontal showsHorizontalScrollIndicator={false}
        style={styles.strip} contentContainerStyle={styles.row} keyboardShouldPersistTaps="handled">
        {topTags.map((tag) => pill(`#${tag.name}`, 'tag_id', tag.id))}
      </ScrollView>}
      <MediaGrid key={JSON.stringify([filter, semantic])} filter={filter} semantic={semantic} />
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, minHeight: 48,
    borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  pill: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth },
  strip: { flexGrow: 0, flexShrink: 0 },
  row: { paddingHorizontal: 16, paddingBottom: 8, gap: 6, alignItems: 'center' },
})
