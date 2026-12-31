import { LinkAlbum } from '@/components/LinkAlbum'
import React, { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import {
  parseMediaTypes,
  toggleMediaType,
  type MobileFacetsPayload,
  type MobileFilter,
  type MobileTagItem,
  type MobileWorkspaceMode,
} from '@contracts/types'
import { mobileApi } from '@/api/client'
import { FilterPill, ScreenHeader } from '@/components/MinimalPrimitives'
import { WorkspaceSwitcher } from '@/components/WorkspaceSwitcher'
import { useSessionStore } from '@/store/sessionStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'
import { MediaGrid } from '../collection'

const types = [['전체', undefined], ['사진', 'photo'], ['RAW', 'raw'], ['동영상', 'video']] as const

export default function Search() {
  const { colors } = useTheme()
  const meta = useSessionStore(s => s.meta)
  const canSearch = useSessionStore(s => s.hasScope('ai:search'))
  const canCurateIn = useSessionStore(s => s.canCurateIn)
  const [workspace, setWorkspace] = useState<MobileWorkspaceMode>('shared')
  const effWorkspace: MobileWorkspaceMode = meta?.roleId ? workspace : 'shared'
  const canCurate = canCurateIn(effWorkspace)
  const [ai, setAi] = useState(false)
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<MobileFilter>({ sort: 'newest' })
  const [options, setOptions] = useState<MobileFacetsPayload>()
  const [topTags, setTopTags] = useState<MobileTagItem[]>([])
  const [searching, setSearching] = useState(false)
  const [smartModalOpen, setSmartModalOpen] = useState(false)
  const [smartName, setSmartName] = useState('')
  const [savingSmart, setSavingSmart] = useState(false)
  const filter = useMemo(() => ({ ...filters, q: query || undefined }), [filters, query])
  const semantic = canSearch && ai
  const isBusy = searching || text.trim() !== query
  const hasAnyFilter = Boolean(
    query ||
      filters.media_type ||
      filters.favorite ||
      filters.pick_flag ||
      filters.min_rating ||
      filters.gps_source ||
      filters.year ||
      filters.place_country ||
      filters.camera_model ||
      filters.tag_ids?.length,
  )

  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 450)
    return () => clearTimeout(timer)
  }, [text])

  useEffect(() => {
    mobileApi.getFacets(effWorkspace).then(setOptions).catch(() => setOptions(undefined))
    mobileApi.listTags({ limit: 200, workspace: effWorkspace }).then((r) => setTopTags(r.tags)).catch(() => setTopTags([]))
  }, [effWorkspace, meta?.roleId])

  async function saveSmartCategory() {
    if (!smartName.trim() || savingSmart) return
    setSavingSmart(true)
    try {
      await mobileApi.createSmartCategory(smartName.trim(), filter, 'sparkles', effWorkspace)
      setSmartModalOpen(false)
      setSmartName('')
      Alert.alert('저장 완료', '스마트 카테고리에 추가했습니다.')
    } catch (e) {
      Alert.alert('저장 실패', e instanceof Error ? e.message : '서버 연결을 확인해 주세요.')
    } finally {
      setSavingSmart(false)
    }
  }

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
      <WorkspaceSwitcher
        kind="general"
        value={effWorkspace}
        onChange={(next) => {
          if (next !== effWorkspace) {
            setFilters({ sort: 'newest' })
            setWorkspace(next)
          }
        }}
      />
      <View style={{ padding: 16, paddingBottom: 10 }}>
        <View style={[styles.bar, { backgroundColor: colors.surface, borderColor: colors.borderStrong }]}>
          <TextInput value={text} onChangeText={setText} returnKeyType="search"
            onSubmitEditing={() => setQuery(text.trim())} clearButtonMode="while-editing"
            placeholder={semantic ? '장면을 설명해 주세요' : '#태그, 파일명, 장소, 카메라 검색'}
            placeholderTextColor={colors.textSecondary} selectionColor={colors.text}
            style={[TABULAR_NUMS, { flex: 1, color: colors.text, fontSize: 16 }]} />
          {isBusy && (
            <ActivityIndicator size="small" color={colors.accent} style={{ marginRight: 8 }} />
          )}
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
        {!semantic && text.trim() === query && <LinkAlbum filter={filter} />}
        {canCurate && !semantic && hasAnyFilter && (
          <FilterPill
            label="스마트 필터 저장"
            onPress={() => {
              setSmartName('')
              setSmartModalOpen(true)
            }}
          />
        )}
        {types.map(([label, type]) => {
          const activeTypes = parseMediaTypes(filters.media_type)
          const active = type === undefined ? activeTypes.length === 0 : activeTypes.includes(type)
          return (
            <FilterPill
              key={label}
              label={label}
              active={active}
              onPress={() =>
                setFilters((prev) => ({
                  ...prev,
                  media_type: toggleMediaType(prev.media_type, type),
                }))
              }
            />
          )
        })}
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
        {(filters.tag_ids?.length ?? 0) > 1 && (
          <FilterPill
            label={filters.tag_match === 'or' ? 'OR (하나 이상)' : 'AND (모두)'}
            active={filters.tag_match === 'or'}
            onPress={() =>
              setFilters((prev) => ({
                ...prev,
                tag_match: prev.tag_match === 'or' ? 'and' : 'or',
              }))
            }
          />
        )}
        {topTags.map((tag) => {
          const selected = filters.tag_ids?.includes(tag.id) ?? false
          return (
            <FilterPill
              key={`tag-${tag.id}`}
              label={`#${tag.name}`}
              active={selected}
              onPress={() =>
                setFilters((prev) => {
                  const current = prev.tag_ids ?? []
                  const next = selected
                    ? current.filter((id) => id !== tag.id)
                    : [...current, tag.id]
                  return {
                    ...prev,
                    tag_id: undefined,
                    tag_ids: next.length > 0 ? next : undefined,
                    tag_match: next.length > 1 ? prev.tag_match || 'and' : undefined,
                  }
                })
              }
            />
          )
        })}
      </ScrollView>}
      <MediaGrid
        filter={filter}
        semantic={semantic}
        workspace={effWorkspace}
        onLoadingChange={setSearching}
      />
      <Modal
        visible={smartModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => { if (!savingSmart) setSmartModalOpen(false) }}
      >
        <View style={{ flex: 1, justifyContent: 'center', padding: 20, backgroundColor: colors.scrim }}>
          <View style={{ padding: 20, gap: 14, backgroundColor: colors.surface, borderRadius: 18 }}>
            <Text style={{ color: colors.text, fontSize: 18, fontWeight: '700' }}>스마트 필터 저장</Text>
            <TextInput
              editable={!savingSmart}
              placeholder="스마트 카테고리 이름"
              placeholderTextColor={colors.textMuted}
              value={smartName}
              onChangeText={setSmartName}
              style={{ color: colors.text, padding: 12, borderRadius: 8, backgroundColor: colors.surfaceElevated }}
            />
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 16 }}>
              <Pressable disabled={savingSmart} onPress={() => setSmartModalOpen(false)}>
                <Text style={{ color: colors.textSecondary }}>취소</Text>
              </Pressable>
              <Pressable disabled={savingSmart || !smartName.trim()} onPress={() => void saveSmartCategory()}>
                <Text style={{ color: smartName.trim() ? colors.accent : colors.textMuted, fontWeight: '600' }}>
                  {savingSmart ? '저장 중…' : '저장'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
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
