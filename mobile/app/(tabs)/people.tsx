import React, { useCallback, useState } from 'react'
import { ActivityIndicator, Alert, FlatList, Modal, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useQueryClient } from '@tanstack/react-query'
import { Image } from 'expo-image'
import type { MobilePersonItem, MobileFaceReviewItem, MobileFaceProposalItem, MobileWorkspaceMode } from '@contracts/types'

import { proposalPages, proposalSizes, reidLabel, type ReIDStatus } from '../../../packages/shared/faceQueue'
import { router, useFocusEffect } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Check, Square, CheckSquare } from 'lucide-react-native'
import { buildMediaImageSource, getFaceQueue, MobileApiError, mobileApi } from '@/api/client'
import { EmptyState, FilterPill, ScreenHeader, SectionCard } from '@/components/MinimalPrimitives'
import { WorkspaceSwitcher } from '@/components/WorkspaceSwitcher'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'

type DirectoryRow = MobilePersonItem | MobileFaceReviewItem | MobileFaceProposalItem

const actions = [
  ['맞음', 'confirm'],
  ['대표추가', 'confirm_as_prototype'],
  ['아님', 'reject'],
  ['무시', 'ignore'],
] as const

function load(tab: number, size: number, page: number, workspace: MobileWorkspaceMode) {
  if (tab === 1) return mobileApi.getFaceProposals(size, page * size, workspace)
  if (tab === 2) return mobileApi.getFaceReviewQueue(100, workspace)
  return mobileApi.listPeople(workspace)
}

export default function People() {
  const meta = useSessionStore((s) => s.meta)
  const readable = useSessionStore((s) => s.hasScope('people:read'))
  const canReviewPeopleIn = useSessionStore((s) => s.canReviewPeopleIn)
  const [workspace, setWorkspace] = useState<MobileWorkspaceMode>('shared')
  const effWorkspace: MobileWorkspaceMode = meta?.roleId ? workspace : 'shared'
  const review = canReviewPeopleIn(effWorkspace)
  const { colors } = useTheme()
  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader title="인물" />
      <WorkspaceSwitcher
        kind="people"
        value={effWorkspace}
        onChange={(next) => setWorkspace(next)}
      />
      {readable ? (
        <Directory
          key={JSON.stringify([meta?.serverId, meta?.catalogEpoch, effWorkspace, meta?.roleId, review])}
          review={review}
          workspace={effWorkspace}
          roleId={meta?.roleId ?? null}
        />
      ) : (
        <EmptyState
          title="인물 보기가 잠겨 있습니다"
          subtitle="이 기기에는 인물 조회 권한이 없습니다."
        />
      )}
    </SafeAreaView>
  )
}

function Directory({
  review,
  workspace,
  roleId,
}: {
  review: boolean
  workspace: MobileWorkspaceMode
  roleId: string | null
}) {
  const tabs = review ? ['등록된 인물', '대표 얼굴 제안', '확인 필요'] : ['등록된 인물']
  const queryClient = useQueryClient()
  const [edit, setEdit] = useState<{ id: number; name: string; draft: string } | null>(null)
  const [names, setNames] = useState<Record<number, string>>({})
  const [selectedReviewIds, setSelectedReviewIds] = useState<Set<number>>(new Set())
  const { colors } = useTheme()
  const title = { color: colors.text, ...TABULAR_NUMS }
  const detail = { color: colors.textSecondary, fontSize: 13, ...TABULAR_NUMS }
  const openCollection = useViewerStore((s) => s.openCollection)
  const setViewerIds = useViewerStore((s) => s.setIds)
  const [selected, select] = useState(0)
  const tab = selected < tabs.length ? selected : 0
  const [version, reload] = React.useReducer((n) => n + 1, 0)
  const saveLock = React.useRef(false)
  const faceQueue = getFaceQueue()
  const jobs = React.useSyncExternalStore(faceQueue.subscribe, faceQueue.getSnapshot)
  const queued = jobs.length > 0
  const [busy, setBusy] = useState(false)
  const [ignoringBatch, setIgnoringBatch] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  type Result = Awaited<ReturnType<typeof load>>
  const snapshots = React.useRef(new Map<number, Result>())
  const [pulling, setPulling] = useState(false)
  const previousVersion = React.useRef(0)
  React.useEffect(() => {
    snapshots.current.clear()
  }, [faceQueue])
  const [data, setData] = useState<Result>()
  const proposalOrder = React.useRef<number[]>([])
  const scrolled = React.useRef(false)
  const [size, setSize] = useState(100)
  const [page, setPage] = useState(0)
  const [total, setTotal] = useState(0)
  const pages = proposalPages(total, size)
  function changePage(nextPage: number, nextSize = size) {
    if (nextPage === page && nextSize === size) return
    scrolled.current = false
    snapshots.current.delete(1)
    setData(undefined)
    setLoading(true)
    setSize(nextSize)
    setPage(nextPage)
  }

  useFocusEffect(
    useCallback(() => {
      if (queued || busy) return
      let active = true
      let timer: ReturnType<typeof setTimeout>
      // Automatic refreshes must never change the native scroll inset.
      setLoading(previousVersion.current !== version || !snapshots.current.has(tab))
      previousVersion.current = version
      setError(false)
      let retries = 0
      async function refresh() {
        try {
          const result = await load(tab, size, page, workspace)
          if (!active || faceQueue !== getFaceQueue() || faceQueue.getSnapshot().length) return
          if ('proposals' in result) {
            // Keep surviving cards in place while the list is scrolled. Newly
            // suggested faces follow them until the next explicit refresh.
            if (scrolled.current) {
              const rank = new Map(proposalOrder.current.map((id, index) => [id, index]))
              const position = (card: MobileFaceProposalItem) => rank.get(card.representative_face_id) ?? rank.size
              result.proposals.sort((a, b) => position(a) - position(b))
            }
            proposalOrder.current = result.proposals.map((card) => card.representative_face_id)
            const count = result.total ?? result.proposals.length
            setTotal(count)
            const last = proposalPages(count, size) - 1
            if (page > last && !result.refreshing && !result.paused) {
              snapshots.current.delete(1)
              setData(undefined)
              setPage(last)
              return
            }
          }
          snapshots.current.set(tab, result)
          setData(result)
          if ('items' in result) {
            const valid = new Set(result.items.map((r) => r.face_id))
            setSelectedReviewIds((prev) => new Set([...prev].filter((id) => valid.has(id))))
          }
          if ('proposals' in result && result.refreshing) {
            if (++retries <= 10) timer = setTimeout(refresh, Math.min(retries * 1000, 5000))
            else setData({ ...result, refreshing: false, paused: true })
          }
        } catch {
          if (active) setError(true)
        } finally {
          if (active) {
            setLoading(false)
            setPulling(false)
          }
        }
      }
      void refresh()
      return () => {
        active = false
        clearTimeout(timer)
      }
    }, [tab, version, queued, busy, faceQueue, size, page]),
  )

  const [matching, setMatching] = useState<ReIDStatus>()
  const lastCompleted = React.useRef<number | null>(null)
  useFocusEffect(useCallback(() => {
    if (!review) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      let delay = queued || busy ? 1000 : 8000
      try {
        const next = await mobileApi.getReIDStatus(workspace)
        if (!active || faceQueue !== getFaceQueue()) return
        setMatching(next)
        if (next.state === 'idle') lastCompleted.current = 0
        if (next.state === 'completed') {
          if (lastCompleted.current !== null && lastCompleted.current !== next.revision) reload()
          lastCompleted.current = next.revision
        } else if (next.state === 'queued' || next.state === 'running') {
          lastCompleted.current = 0
          delay = 500
        }
      } catch {
        // A temporary connection failure must not undo a saved registration.
        delay = 3000
      }
      if (active) timer = setTimeout(check, delay)
    }
    void check()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [review, queued, busy, faceQueue]))

  function queueFace(id: number, action: string, submit: () => Promise<unknown>) {
    if (saveLock.current) return
    const session = faceQueue
    faceQueue.enqueue({
      id, action,
      run: async () => {
        if (session !== getFaceQueue()) return
        await submit()
        if (session !== getFaceQueue()) return
        snapshots.current.clear()
        setData((prev) => {
          if (!prev || 'people' in prev) return prev
          if ('proposals' in prev) return { ...prev, proposals: prev.proposals.filter((p) => p.representative_face_id !== id) }
          return { ...prev, items: prev.items.filter((r) => r.face_id !== id) }
        })
        setNames((prev) => ({ ...prev, [id]: '' }))
        setSelectedReviewIds((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      },
      fail: (err) => {
        if (session !== getFaceQueue()) return
        Alert.alert('변경하지 못했습니다', err instanceof MobileApiError && err.status === 409
          ? '후보 인물이 바뀌었습니다. 다시 확인해 주세요.'
          : '연결 상태를 확인하고 다시 시도해 주세요.')
      },
    })
  }

  async function save(action: () => Promise<unknown>) {
    if (saveLock.current || faceQueue.getSnapshot().length) return
    saveLock.current = true
    setBusy(true)
    try {
      await action()
      snapshots.current.clear()
      setData(undefined)
      setSelectedReviewIds(new Set())
    } catch (e) {
      Alert.alert('변경하지 못했습니다', e instanceof MobileApiError && e.status === 409
        ? e.message
        : '연결 상태를 확인하고 다시 시도해 주세요.')
    } finally {
      saveLock.current = false
      setBusy(false)
    }
  }

  function face(id: number | null, size?: number) {
    return (
      <Image
        source={id ? buildMediaImageSource('face', id, undefined, workspace, roleId) : null}
        style={{
          width: size ?? '84%',
          aspectRatio: 1,
          borderRadius: 999,
          backgroundColor: colors.surfaceElevated,
        }}
      />
    )
  }

  function openPhoto(mediaId: number, poolIds: number[]) {
    setViewerIds(poolIds.length > 0 ? poolIds : [mediaId], workspace)
    router.push(`/viewer/${mediaId}`)
  }

  const reviewItems = React.useMemo(() => data && 'items' in data ? data.items : [], [data])
  const allReviewSelected =
    reviewItems.length > 0 && selectedReviewIds.size === reviewItems.length

  const rows: DirectoryRow[] = !data ? [] : 'people' in data ? data.people
    : 'items' in data ? data.items : data.proposals
  const refreshing = data && 'proposals' in data && data.refreshing
  const paused = data && 'proposals' in data && data.paused
  const reviewPool = React.useMemo(() => Array.from(new Set(reviewItems.map((r) => r.media_id))), [reviewItems])

  return (
    <>
      {review && edit && (
        <Modal transparent animationType="fade" onRequestClose={() => { if (!busy) setEdit(null) }}>
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: colors.scrim }}>
            <View style={{ padding: 20, gap: 16, borderRadius: 18, backgroundColor: colors.surface }}>
              <Text style={[title, { fontWeight: '700' }]}>인물 이름 수정</Text>
              <TextInput autoFocus selectTextOnFocus accessibilityLabel="새 인물 이름"
                value={edit.draft} maxLength={100} editable={!busy}
                onChangeText={draft => setEdit({ ...edit, draft })}
                style={[title, { padding: 12, borderRadius: 10, backgroundColor: colors.surfaceElevated }]} />
              <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 24 }}>
                <Pressable hitSlop={10} disabled={busy} onPress={() => setEdit(null)}>
                  <Text style={title}>취소</Text>
                </Pressable>
                <Pressable hitSlop={10} disabled={busy || queued || !edit.draft.trim()}
                  onPress={() => save(async () => {
                    await mobileApi.renamePerson(edit.id, edit.draft.trim(), edit.name, workspace)
                    void queryClient.invalidateQueries({ queryKey: ['mobile-media-detail'] })
                    setEdit(null)
                  })}>
                  {busy ? <ActivityIndicator color={colors.accent} /> :
                    <Text style={{ color: !edit.draft.trim() || queued ? colors.textMuted : colors.accent }}>저장</Text>}
                </Pressable>
              </View>
            </View>
          </KeyboardAvoidingView>
        </Modal>
      )}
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
                  scrolled.current = false
                  setData(snapshots.current.get(i))
                  setSelectedReviewIds(new Set())
                  select(i)
                }
              }}
            />
          ))}
        </ScrollView>
      </View>

      {tab === 1 && (
        <View style={{ paddingHorizontal: 16, paddingBottom: 6, gap: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <Text style={detail}>페이지당</Text>
            {proposalSizes.map((n) => (
              <FilterPill key={n} label={`${n.toLocaleString()}개`} active={size === n}
                onPress={() => changePage(0, n)} />
            ))}
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
            <Text style={[detail, { flex: 1 }]}>현재 제안 {total.toLocaleString()}개</Text>
            <Pressable accessibilityRole="button" disabled={!page} hitSlop={6}
              onPress={() => changePage(page - 1)} style={{ paddingVertical: 10, opacity: page ? 1 : 0.35 }}>
              <Text style={title}>이전</Text>
            </Pressable>
            <Text style={detail}>{page + 1} / {pages}</Text>
            <Pressable accessibilityRole="button" disabled={page + 1 >= pages} hitSlop={6}
              onPress={() => changePage(page + 1)} style={{ paddingVertical: 10, opacity: page + 1 < pages ? 1 : 0.35 }}>
              <Text style={title}>다음</Text>
            </Pressable>
          </View>
        </View>
      )}

      {review && (
        <View style={{ height: 44, paddingHorizontal: 16, justifyContent: 'center', gap: 5 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text numberOfLines={1} adjustsFontSizeToFit style={[detail, { flex: 1 }]}>
              {matching && matching.state !== 'idle' ? reidLabel(matching) : 'Re-ID 대기'}
            </Text>
            {error || paused ? (
              <Pressable accessibilityRole="button" hitSlop={8} onPress={reload}>
                <Text numberOfLines={1} style={detail}>{error ? '조회 실패 · 재시도' : '갱신 대기 · 다시 확인'}</Text>
              </Pressable>
            ) : refreshing ? <Text numberOfLines={1} style={detail}>제안 갱신 중…</Text> : null}
          </View>
          <View accessibilityRole="progressbar" accessibilityLabel="Re-ID"
            accessibilityValue={{ min: 0, max: 100, now: matching?.percent ?? 0 }}
            style={{ height: 4, borderRadius: 2, backgroundColor: colors.border }}>
            <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.accent,
              width: `${matching?.percent ?? 0}%` }} />
          </View>
        </View>
      )}

      {tab === 2 && reviewItems.length > 0 ? (
        <View
          style={[
            styles.batchBar,
            { backgroundColor: colors.surface, borderBottomColor: colors.border },
          ]}
        >
          <Pressable
            onPress={() => {
              if (allReviewSelected) setSelectedReviewIds(new Set())
              else setSelectedReviewIds(new Set(reviewItems.map((it) => it.face_id)))
            }}
            style={styles.selectAllBtn}
          >
            {allReviewSelected ? (
              <CheckSquare size={17} color={colors.accent} />
            ) : (
              <Square size={17} color={colors.textSecondary} />
            )}
            <Text style={[title, { fontSize: 13 }]}>
              전체 ({selectedReviewIds.size}/{reviewItems.length})
            </Text>
          </Pressable>

          <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
            <Pressable
              disabled={selectedReviewIds.size === 0 || busy || queued}
              onPress={() =>
                save(() => mobileApi.reviewFacesBatch(Array.from(selectedReviewIds), 'confirm', undefined, workspace))
              }
              style={[
                styles.batchPrimaryBtn,
                {
                  backgroundColor: colors.accent,
                  opacity: selectedReviewIds.size === 0 || busy || queued ? 0.35 : 1,
                },
              ]}
            >
              <Check size={14} color="#FFFFFF" />
              <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
                일괄 맞음 ({selectedReviewIds.size})
              </Text>
            </Pressable>
            <Pressable
              disabled={selectedReviewIds.size === 0 || busy || queued}
              onPress={() =>
                save(() => mobileApi.reviewFacesBatch(Array.from(selectedReviewIds), 'reject', undefined, workspace))
              }
              style={[
                styles.batchSecondaryBtn,
                {
                  backgroundColor: colors.surfaceElevated,
                  borderColor: colors.borderStrong,
                  opacity: selectedReviewIds.size === 0 || busy || queued ? 0.35 : 1,
                },
              ]}
            >
              <Text style={[title, { fontSize: 12 }]}>아님</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!selectedReviewIds.size || busy || queued}
              onPress={() => {
                const ids = Array.from(selectedReviewIds)
                Alert.alert('선택한 ' + ids.length + '개를 무시할까요?',
                  '같은 묶음의 얼굴도 함께 무시합니다. 사진은 유지됩니다.', [
                    { text: '취소', style: 'cancel' },
                    { text: '일괄 무시', onPress: () => save(async () => {
                      setIgnoringBatch(true)
                      try {
                        const expected = Object.fromEntries(reviewItems
                          .filter(item => selectedReviewIds.has(item.face_id))
                          .map(item => [item.face_id, item.person_id]))
                        await mobileApi.reviewFacesBatch(ids, 'ignore', expected, workspace)
                      } finally {
                        setIgnoringBatch(false)
                      }
                    }) },
                  ])
              }}
              style={[styles.batchSecondaryBtn, {
                backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong,
                opacity: !selectedReviewIds.size || busy || queued ? 0.45 : 1,
              }]}
            >
              {ignoringBatch ? <ActivityIndicator size="small" color={colors.text} /> :
                <Text style={[title, { fontSize: 12 }]}>일괄 무시</Text>}
            </Pressable>
          </View>
        </View>
      ) : null}

      <FlatList<DirectoryRow>
        key={tab === 1 ? `proposals-${size}-${page}` : tab}
        data={rows}
        keyExtractor={(row) => 'id' in row ? String(row.id) : 'face_id' in row ? String(row.face_id) : row.cluster_id}
        numColumns={tab === 0 ? 3 : 1}
        initialNumToRender={tab === 0 ? 5 : 4}
        maxToRenderPerBatch={4}
        windowSize={3}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, gap: tab === 0 ? 24 : 12, paddingBottom: 32, paddingTop: 6 }}
        onScroll={tab === 1 ? (event) => { scrolled.current = event.nativeEvent.contentOffset.y > 0 } : undefined}
        scrollEventThrottle={100}
        maintainVisibleContentPosition={tab === 1 ? { minIndexForVisible: 0 } : undefined}
        refreshControl={
          <RefreshControl refreshing={pulling} onRefresh={() => {
            scrolled.current = false
            setPulling(true)
            reload()
          }} tintColor={colors.text} />
        }
        ListHeaderComponent={!review && error
          ? <EmptyState title="불러오지 못했습니다" actionLabel="다시 시도" onAction={reload} />
          : undefined}
        ListEmptyComponent={loading ? <ActivityIndicator color={colors.text} /> : !error && !refreshing && !paused ? (
          <EmptyState title={['등록된 인물이 없습니다', '새로운 제안이 없습니다', '확인할 얼굴이 없습니다'][tab]} />
        ) : undefined}
        renderItem={({ item: row }) => {
          if ('id' in row) {
            const person = row
            return (
              <View key={person.id} style={{ width: '33.33%', alignItems: 'center' }}>
              <Pressable
                style={{ width: '100%', alignItems: 'center', gap: 5 }}
                onPress={() => {
                  openCollection(person.name, { person_id: person.id }, workspace)
                  router.push('/collection')
                }}
              >
                {face(person.cover_face_id)}
                <Text numberOfLines={1} style={[title, { fontWeight: '600' }]}>
                  {person.name}
                </Text>
                <Text style={detail}>{person.photo_count.toLocaleString()}장</Text>
              </Pressable>
              {review && (
                <Pressable accessibilityRole="button" accessibilityLabel={person.name + ' 이름 수정'}
                  disabled={busy || queued} style={{ padding: 10, opacity: busy || queued ? 0.45 : 1 }}
                  onPress={() => setEdit({ id: person.id, name: person.name, draft: person.name })}>
                  <Text style={{ color: colors.accent, fontSize: 13 }}>이름 수정</Text>
                </Pressable>
              )}
              </View>
            )
          }
          if ('face_id' in row) {
            const item = row
            const job = jobs.find((j) => j.id === item.face_id)
            const isChecked = selectedReviewIds.has(item.face_id)
            return (
              <SectionCard
                key={item.face_id}
                style={{
                  gap: 14,
                  borderColor: isChecked ? colors.accent : colors.border,
                }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                  <Pressable
                    hitSlop={10}
                    onPress={() =>
                      setSelectedReviewIds((prev) => {
                        const next = new Set(prev)
                        if (next.has(item.face_id)) next.delete(item.face_id)
                        else next.add(item.face_id)
                        return next
                      })
                    }
                  >
                    {isChecked ? (
                      <CheckSquare size={20} color={colors.accent} />
                    ) : (
                      <Square size={20} color={colors.textMuted} />
                    )}
                  </Pressable>
                  <Pressable onPress={() => openPhoto(item.media_id, reviewPool)}>
                    {face(item.face_id, 68)}
                  </Pressable>
                  <View style={{ flex: 1, gap: 4 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <Text style={[title, { fontSize: 17, fontWeight: '600' }]}>
                        {item.person_name}?
                      </Text>
                      {(item.duplicate_count ?? 1) > 1 ? (
                        <Text
                          style={[
                            detail,
                            {
                              fontSize: 11,
                              paddingHorizontal: 6,
                              paddingVertical: 2,
                              borderRadius: 6,
                              backgroundColor: colors.surfaceElevated,
                            },
                          ]}
                        >
                          동일 {item.duplicate_count}건 묶음
                        </Text>
                      ) : null}
                    </View>
                    <Text style={detail}>
                      유사도 {Math.round(item.match_score * 100)}%
                      {item.margin_score != null
                        ? ` · 마진 ${Math.round(item.margin_score * 100)}%`
                        : ''}
                    </Text>
                    {item.filename ? (
                      <Text numberOfLines={1} style={[detail, { fontSize: 11 }]}>
                        {item.filename}
                      </Text>
                    ) : null}
                  </View>
                </View>
                <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                  {job || busy ? (
                    <View style={styles.busyButton}>
                      <ActivityIndicator size="small" color="#fff" />
                      <Text style={styles.busyText}>{job && job !== jobs[0] ? '대기 중' : '처리 중…'}</Text>
                    </View>
                  ) : actions.map(([label, action]) => (
                    <FilterPill
                      key={action}
                      label={label}
                      active={action === 'confirm'}
                      onPress={() => queueFace(item.face_id, action, () => mobileApi.reviewFace(item.face_id, action, item.person_id, workspace))}
                    />
                  ))}
                </View>
              </SectionCard>
            )
          }
          const proposal = row
          const id = proposal.representative_face_id
          const job = jobs.find((j) => j.id === id)
          const pending = !!job || busy
          const name = names[id] ?? ''
          const ignoring = job?.action === 'ignore'
          const labeling = job?.action === 'label'
          const progress = job === jobs[0] ? '처리 중…' : '대기 중'
          const poolIds =
            proposal.media_ids && proposal.media_ids.length > 0
              ? proposal.media_ids
              : Array.from(
                  new Set([
                    proposal.representative_media_id,
                    ...proposal.samples.map((s) => s.media_id),
                  ]),
                )
          return (
            <SectionCard key={proposal.cluster_id} style={{ gap: 12 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                <Pressable onPress={() => openPhoto(proposal.representative_media_id, poolIds)}>
                  {face(id, 76)}
                </Pressable>
                <View style={{ flex: 1, gap: 8 }}>
                  <Text style={detail}>얼굴 샘플 {proposal.count}개 · 탭하여 사진 보기</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                    {proposal.samples.slice(1, 7).map((s) => (
                      <Pressable key={s.face_id} onPress={() => openPhoto(s.media_id, poolIds)}>
                        {face(s.face_id, 34)}
                      </Pressable>
                    ))}
                  </ScrollView>
                </View>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <TextInput
                  editable={!pending}
                  value={name}
                  onChangeText={(value) => setNames((prev) => ({ ...prev, [id]: value }))}
                  placeholder="이름 입력 (기존 이름 입력 시 자동 합쳐짐)"
                  placeholderTextColor={colors.textSecondary}
                  style={[
                    title,
                    {
                      flex: 1,
                      padding: 10,
                      borderRadius: 8,
                      backgroundColor: colors.surfaceElevated,
                    },
                  ]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !name.trim() || pending, busy: labeling }}
                  style={pending ? styles.busyButton : undefined}
                  disabled={!name.trim() || pending}
                  hitSlop={8}
                  onPress={() =>
                    queueFace(id, 'label',
                      () => mobileApi.labelFace({
                        face_id: id,
                        name: name.trim(),
                        add_as_prototype: true,
                      }, workspace),
                    )
                  }
                >
                  {labeling && <ActivityIndicator size="small" color="#fff" />}
                  <Text style={pending ? styles.busyText : name.trim() ? title : detail}>
                    {labeling ? progress : '등록'}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`유사 얼굴 ${proposal.count}건 전체 무시`}
                  accessibilityState={{ disabled: pending, busy: ignoring }}
                  disabled={pending}
                  style={pending ? styles.busyButton : styles.ignoreButton}
                  onPress={() => queueFace(id, 'ignore', async () => {
                    const { processed, skipped } = await mobileApi.ignoreFaceProposal(proposal.face_ids, workspace)
                    if (faceQueue === getFaceQueue() && skipped > 0) {
                      Alert.alert('전체 무시 결과', `${processed}건을 무시하고 상태가 바뀐 ${skipped}건은 제외했습니다.`)
                    }
                  })}
                >
                  {ignoring && <ActivityIndicator size="small" color="#fff" />}
                  <Text style={pending ? styles.busyText : detail}>
                    {ignoring ? progress : '전체 무시'}
                  </Text>
                </Pressable>
              </View>
            </SectionCard>
          )
        }}
      />
    </>
  )
}

const styles = StyleSheet.create({
  ignoreButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
  busyButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#56565B',
  },
  busyText: { color: '#fff', fontSize: 13 },
  batchBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  selectAllBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  batchPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 8,
  },
  batchSecondaryBtn: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
})
