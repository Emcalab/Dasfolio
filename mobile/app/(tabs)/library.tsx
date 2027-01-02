import React, { useCallback, useMemo, useState } from 'react'
import { Alert, Modal, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native'
import { Image } from 'expo-image'
import { router, useFocusEffect } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'
import { ChevronDown, ChevronRight, Folder, FolderOpen, Grid2x2, Grid3x3, Hash, LayoutGrid } from 'lucide-react-native'
import { buildMediaImageSource, mobileApi } from '@/api/client'
import { EmptyState, FilterPill, ScreenHeader, SectionCard } from '@/components/MinimalPrimitives'
import { WorkspaceSwitcher } from '@/components/WorkspaceSwitcher'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'
import {
  ALBUM_SORT_OPTIONS,
  getAlbumCardMetrics,
  nextAlbumColumns,
  normalizeAlbumColumns,
  normalizeAlbumSort,
  sortMobileAlbums,
} from '@/utils/albumGrid'
import {
  describeFilterChips,
  formatBytes,
  type MobileDirectoryItem,
  type MobileFilter,
  type MobileWorkspaceMode,
} from '@contracts/types'

const TAG_CATEGORY_LABELS: Record<string, string> = {
  all: '전체',
  scene: 'AI 장면',
  place: '장소',
  user: '사용자',
  person: '인물',
  folder: '폴더',
  camera: '카메라',
  media: '미디어',
  date: '날짜',
}

interface MobileFolderNode {
  key: string
  name: string
  storageId: number
  dirPath: string
  count: number
  children: MobileFolderNode[]
}

function buildMobileFolderTree(directories: MobileDirectoryItem[]): MobileFolderNode[] {
  const roots: MobileFolderNode[] = []
  const byKey = new Map<string, MobileFolderNode>()
  const multiStorage = new Set(directories.map((d) => d.storage_id)).size > 1

  for (const d of directories) {
    const clean = (d.dir_path || '').replace(/^\/+|\/+$/g, '')
    const parts = clean ? clean.split('/').filter(Boolean) : ['(최상단 루트)']
    const segments = multiStorage ? [`저장소 #${d.storage_id}`, ...parts] : parts

    let parentList = roots
    let accPath = ''
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      const isStorageHeader = multiStorage && i === 0
      if (!isStorageHeader) {
        accPath = seg === '(최상단 루트)' ? '' : accPath ? `${accPath}/${seg}` : seg
      }
      const key = `${d.storage_id}:${isStorageHeader ? '__root__' : accPath}`
      let node = byKey.get(key)
      if (!node) {
        node = {
          key,
          name: seg,
          storageId: d.storage_id,
          dirPath: accPath,
          count: 0,
          children: [],
        }
        byKey.set(key, node)
        parentList.push(node)
      }
      node.count += d.count
      parentList = node.children
    }
  }

  const sortNodes = (list: MobileFolderNode[]) => {
    list.sort((a, b) => a.name.localeCompare(b.name, 'ko'))
    for (const n of list) sortNodes(n.children)
  }
  sortNodes(roots)
  return roots
}

function collectBranchKeys(nodes: MobileFolderNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.children.length > 0) {
      out.push(n.key)
      collectBranchKeys(n.children, out)
    }
  }
  return out
}

function load(tab: number, workspace: MobileWorkspaceMode) {
  switch (tab) {
    case 1: return mobileApi.listTags({ limit: 500, workspace })
    case 2: return mobileApi.listSmartCategories(workspace)
    case 3: return mobileApi.getRawSummary(workspace)
    case 4: return mobileApi.getDirectories(undefined, undefined, workspace)
    default: return mobileApi.listAlbums(workspace)
  }
}

export default function Library() {
  const { width } = useWindowDimensions()
  const meta = useSessionStore((s) => s.meta)
  const canCurateIn = useSessionStore((s) => s.canCurateIn)
  const [workspace, setWorkspace] = useState<MobileWorkspaceMode>('shared')
  const effWorkspace: MobileWorkspaceMode = meta?.roleId ? workspace : 'shared'
  const writable = canCurateIn(effWorkspace)
  const folders = useSessionStore((s) => s.hasScope('search:folders'))
  const prefs = useSessionStore((s) => s.prefs)
  const updatePrefs = useSessionStore((s) => s.updatePrefs)
  const albumSort = normalizeAlbumSort(prefs.albumSort)
  const albumColumns = normalizeAlbumColumns(prefs.albumColumns)
  const cardMetrics = useMemo(() => getAlbumCardMetrics(albumColumns, width, 16), [albumColumns, width])
  const tabs = ['앨범', '태그', '스마트 카테고리', 'RAW 보관함', ...(folders ? ['폴더'] : [])]
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const { colors } = useTheme()
  const title = { color: colors.text, ...TABULAR_NUMS }
  const detail = { color: colors.textSecondary, fontSize: 13, ...TABULAR_NUMS }
  const openCollection = useViewerStore((s) => s.openCollection)
  const [selected, select] = useState(0)
  const tab = selected < tabs.length ? selected : 0
  const [version, reload] = React.useReducer((n) => n + 1, 0)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [data, setData] = useState<Awaited<ReturnType<typeof load>>>()

  const [tagQuery, setTagQuery] = useState('')
  const [tagCategory, setTagCategory] = useState('all')
  // Default expanded: store only collapsed folder keys
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set())

  useFocusEffect(
    useCallback(() => {
      let active = true
      setLoading(true)
      setError(false)
      load(tab, effWorkspace)
        .then((result) => {
          if (active) setData(result)
        })
        .catch(() => {
          if (active) setError(true)
        })
        .finally(() => {
          if (active) setLoading(false)
        })
      return () => {
        active = false
      }
    }, [tab, effWorkspace, meta?.roleId, version]),
  )

  async function save(action: () => Promise<unknown>) {
    if (busy) return
    setBusy(true)
    try {
      await action()
      reload()
    } catch {
      Alert.alert('변경하지 못했습니다', '연결 상태를 확인하고 다시 시도해 주세요.')
    } finally {
      setBusy(false)
    }
  }

  function open(label: string, filter: MobileFilter) {
    openCollection(label, filter, effWorkspace)
    router.push('/collection')
  }

  function remove(label: string, action: () => Promise<unknown>) {
    if (!writable) return null
    return (
      <Pressable
        hitSlop={8}
        disabled={busy}
        onPress={() =>
          Alert.alert('삭제하시겠습니까?', label, [
            { text: '취소', style: 'cancel' },
            { text: '삭제', style: 'destructive', onPress: () => save(action) },
          ])
        }
      >
        <Text style={detail}>삭제</Text>
      </Pressable>
    )
  }

  const sortedAlbums = useMemo(
    () => (data && 'albums' in data ? sortMobileAlbums(data.albums, albumSort) : []),
    [data, albumSort],
  )

  const folderRoots = useMemo(
    () => (data && 'directories' in data ? buildMobileFolderTree(data.directories) : []),
    [data],
  )
  const folderBranchKeys = useMemo(() => collectBranchKeys(folderRoots), [folderRoots])
  const allFoldersCollapsed =
    folderBranchKeys.length > 0 && folderBranchKeys.every((k) => collapsedDirs.has(k))

  const tagCategories = useMemo(() => {
    if (!data || !('tags' in data)) return ['all']
    const set = new Set<string>(['all'])
    for (const t of data.tags) set.add(t.category)
    return Array.from(set)
  }, [data])

  const filteredTags = useMemo(() => {
    if (!data || !('tags' in data)) return []
    const needle = tagQuery.trim().toLowerCase()
    return data.tags.filter((t) => {
      if (tagCategory !== 'all' && t.category !== tagCategory) return false
      if (needle && !t.name.toLowerCase().includes(needle)) return false
      return true
    })
  }, [data, tagCategory, tagQuery])

  function toggleDir(key: string) {
    setCollapsedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function renderFolderNode(node: MobileFolderNode, depth: number) {
    const hasChildren = node.children.length > 0
    const expanded = !collapsedDirs.has(node.key)
    return (
      <View key={node.key}>
        <View
          style={[
            styles.folderRow,
            {
              paddingLeft: 12 + depth * 18,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface,
            },
          ]}
        >
          {hasChildren ? (
            <Pressable
              hitSlop={10}
              onPress={() => toggleDir(node.key)}
              style={styles.chevronBtn}
            >
              {expanded ? (
                <ChevronDown size={16} color={colors.textSecondary} />
              ) : (
                <ChevronRight size={16} color={colors.textSecondary} />
              )}
            </Pressable>
          ) : (
            <View style={styles.chevronBtn} />
          )}
          <Pressable
            style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}
            onPress={() => open(node.name, { dir_path: node.dirPath, storage_id: node.storageId })}
          >
            {hasChildren && expanded ? (
              <FolderOpen size={16} color={colors.accent} />
            ) : (
              <Folder size={16} color={colors.textSecondary} />
            )}
            <Text numberOfLines={1} style={[title, { flex: 1, fontSize: 14, fontWeight: '500' }]}>
              {node.name}
            </Text>
            <Text style={detail}>{node.count.toLocaleString()}개</Text>
          </Pressable>
        </View>
        {hasChildren && expanded ? node.children.map((child) => renderFolderNode(child, depth + 1)) : null}
      </View>
    )
  }

  const empty =
    data &&
    (tab === 0 && 'albums' in data
      ? !data.albums.length
      : tab === 1 && 'tags' in data
        ? !data.tags.length
        : tab === 2 && 'categories' in data
          ? !data.categories.length
          : tab === 4 && 'directories' in data
            ? !data.directories.length
            : false)

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader
        title="보관함"
        right={
          tab === 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Pressable
                hitSlop={8}
                accessibilityLabel={`앨범 보기 크기 ${albumColumns}열`}
                onPress={() => void updatePrefs({ albumColumns: nextAlbumColumns(albumColumns) })}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 999,
                  backgroundColor: colors.surfaceElevated,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.borderStrong,
                }}
              >
                {albumColumns === 2 ? (
                  <Grid2x2 size={14} color={colors.text} />
                ) : albumColumns === 3 ? (
                  <Grid3x3 size={14} color={colors.text} />
                ) : (
                  <LayoutGrid size={14} color={colors.text} />
                )}
                <Text style={[TABULAR_NUMS, { color: colors.text, fontSize: 12, fontWeight: '600' }]}>
                  {albumColumns}열
                </Text>
              </Pressable>
              {writable ? (
                <FilterPill
                  label="새 앨범"
                  onPress={() => {
                    setName('')
                    setCreating(true)
                  }}
                />
              ) : null}
            </View>
          ) : folders && tab === 4 && folderBranchKeys.length > 0 ? (
            <FilterPill
              label={allFoldersCollapsed ? '모두 펼치기' : '모두 접기'}
              onPress={() =>
                setCollapsedDirs(allFoldersCollapsed ? new Set() : new Set(folderBranchKeys))
              }
            />
          ) : null
        }
      />
      <WorkspaceSwitcher
        kind="albums"
        value={effWorkspace}
        onChange={(next) => {
          if (next !== effWorkspace) {
            setData(undefined)
            setWorkspace(next)
          }
        }}
      />
      <View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ padding: 16, gap: 6 }}
        >
          {tabs.map((label, i) => (
            <FilterPill
              key={label}
              label={label}
              active={tab === i}
              onPress={() => {
                if (tab !== i) {
                  setData(undefined)
                  select(i)
                }
              }}
            />
          ))}
        </ScrollView>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, gap: 12, paddingBottom: 32 }}
        refreshControl={
          <RefreshControl refreshing={loading} onRefresh={reload} tintColor={colors.text} />
        }
      >
        {error && <EmptyState title="불러오지 못했습니다" actionLabel="다시 시도" onAction={reload} />}
        {empty && !loading && !error && <EmptyState title="아직 항목이 없습니다" />}

        {tab === 0 && data && 'albums' in data && sortedAlbums.length > 0 && (
          <View style={{ gap: 12 }}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 6 }}
            >
              {ALBUM_SORT_OPTIONS.map((opt) => (
                <FilterPill
                  key={opt.key}
                  label={opt.label}
                  active={albumSort === opt.key}
                  onPress={() => void updatePrefs({ albumSort: opt.key })}
                />
              ))}
            </ScrollView>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: cardMetrics.gap }}>
              {sortedAlbums.map((album) => (
                <View key={album.id} style={{ width: cardMetrics.cardWidth, gap: albumColumns === 4 ? 3 : 6 }}>
                  <Pressable
                    onPress={() => open(album.name, { album_id: album.id })}
                    onLongPress={
                      writable && !cardMetrics.showInlineDelete
                        ? () =>
                            Alert.alert('삭제하시겠습니까?', album.name, [
                              { text: '취소', style: 'cancel' },
                              { text: '삭제', style: 'destructive', onPress: () => save(() => mobileApi.deleteAlbum(album.id, effWorkspace)) },
                            ])
                        : undefined
                    }
                  >
                    <Image
                      source={
                        album.cover_media_id ? buildMediaImageSource('thumb', album.cover_media_id, undefined, effWorkspace, meta?.roleId) : null
                      }
                      style={{
                        width: '100%',
                        aspectRatio: 1,
                        borderRadius: cardMetrics.borderRadius,
                        backgroundColor: colors.surfaceElevated,
                      }}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        title,
                        {
                          marginTop: albumColumns === 4 ? 4 : 6,
                          fontSize: cardMetrics.titleFontSize,
                          fontWeight: '600',
                        },
                      ]}
                    >
                      {album.name}
                    </Text>
                  </Pressable>
                  <View style={styles.row}>
                    <Text style={[detail, { fontSize: cardMetrics.metaFontSize }]}>
                      {album.media_count.toLocaleString()}개
                    </Text>
                    {cardMetrics.showInlineDelete ? remove(album.name, () => mobileApi.deleteAlbum(album.id, effWorkspace)) : null}
                  </View>
                </View>
              ))}
            </View>
          </View>
        )}

        {tab === 1 && data && 'tags' in data && data.tags.length > 0 && (
          <View style={{ gap: 12 }}>
            <TextInput
              value={tagQuery}
              onChangeText={setTagQuery}
              placeholder="태그 검색..."
              placeholderTextColor={colors.textSecondary}
              clearButtonMode="while-editing"
              style={[
                title,
                {
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderRadius: 10,
                  backgroundColor: colors.surface,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.borderStrong,
                  fontSize: 14,
                },
              ]}
            />
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 6 }}
            >
              {tagCategories.map((cat) => (
                <FilterPill
                  key={cat}
                  label={TAG_CATEGORY_LABELS[cat] || cat}
                  active={tagCategory === cat}
                  onPress={() => setTagCategory(cat)}
                />
              ))}
            </ScrollView>
            <View style={styles.tagWrap}>
              {filteredTags.map((tag) => (
                <Pressable
                  key={tag.id}
                  onPress={() => open(`#${tag.name}`, { tag_id: tag.id })}
                  style={[
                    styles.tagChip,
                    {
                      backgroundColor: colors.surface,
                      borderColor: colors.borderStrong,
                    },
                  ]}
                >
                  <Hash size={12} color={colors.textMuted} />
                  <Text style={[title, { fontSize: 13, fontWeight: '500' }]}>{tag.name}</Text>
                  <Text style={[detail, { fontSize: 11 }]}>{tag.count.toLocaleString()}</Text>
                </Pressable>
              ))}
            </View>
            {filteredTags.length === 0 ? (
              <EmptyState title="일치하는 태그가 없습니다" />
            ) : null}
          </View>
        )}

        {tab === 2 &&
          data &&
          'categories' in data &&
          data.categories.map((cat) => (
            <SectionCard key={cat.id} style={styles.row}>
              <Pressable style={{ flex: 1, gap: 8 }} onPress={() => open(cat.name, cat.filter)}>
                <Text style={title}>{cat.name}</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
                  {describeFilterChips(cat.filter).map((chip) => (
                    <Text
                      key={chip.key}
                      style={[detail, styles.chip, { borderColor: colors.borderStrong }]}
                    >
                      {chip.label}
                    </Text>
                  ))}
                </View>
              </Pressable>
              {remove(cat.name, () => mobileApi.deleteSmartCategory(cat.id, effWorkspace))}
            </SectionCard>
          ))}

        {tab === 3 && data && 'summary' in data && (
          <>
            <SectionCard style={{ gap: 8 }}>
              <Text style={[title, { fontSize: 22 }]}>
                {data.summary.total_raw.toLocaleString()}개 · {formatBytes(data.summary.total_bytes)}
              </Text>
              <Text style={detail}>
                페어 {data.summary.paired_count} / RAW 단독 {data.summary.raw_only_count}
              </Text>
            </SectionCard>
            {data.by_ext.map((row) => (
              <Pressable
                key={row.ext}
                onPress={() => open(row.ext, { media_type: 'raw', raw_ext: row.ext })}
              >
                <SectionCard style={styles.row}>
                  <Text style={title}>{row.ext.toUpperCase()}</Text>
                  <Text style={detail}>
                    {row.count}개 · {formatBytes(row.total_bytes)}
                  </Text>
                </SectionCard>
              </Pressable>
            ))}
          </>
        )}

        {tab === 4 && folders && data && 'directories' in data && folderRoots.length > 0 && (
          <View
            style={[
              styles.treeBox,
              { borderColor: colors.borderStrong, backgroundColor: colors.surface },
            ]}
          >
            {folderRoots.map((root) => renderFolderNode(root, 0))}
          </View>
        )}
      </ScrollView>
      <Modal visible={creating && writable} transparent onRequestClose={() => setCreating(false)}>
        <View style={{ flex: 1, padding: 24, paddingTop: '25%', backgroundColor: colors.scrim }}>
          <SectionCard style={{ gap: 16 }}>
            <Text style={[title, { fontSize: 18 }]}>새 앨범</Text>
            <TextInput
              autoFocus
              placeholder="앨범 이름"
              placeholderTextColor={colors.textSecondary}
              style={[title, { padding: 12, backgroundColor: colors.surfaceElevated, borderRadius: 8 }]}
              value={name}
              onChangeText={setName}
            />
            <View style={styles.row}>
              <FilterPill label="취소" onPress={() => setCreating(false)} />
              <Pressable
                disabled={!name.trim() || busy}
                onPress={() =>
                  save(async () => {
                    await mobileApi.createAlbum(name.trim(), '', [], effWorkspace)
                    setCreating(false)
                  })
                }
              >
                <Text style={name.trim() && !busy ? title : detail}>만들기</Text>
              </Pressable>
            </View>
          </SectionCard>
        </View>
      </Modal>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 20, justifyContent: 'space-between' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  chip: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  tagWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tagChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
  },
  treeBox: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 12,
    paddingRight: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  chevronBtn: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
