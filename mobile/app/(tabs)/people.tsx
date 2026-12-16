import React, { useCallback, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { Image } from 'expo-image'
import { router, useFocusEffect } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Check, Square, CheckSquare } from 'lucide-react-native'
import { buildMediaImageSource, getFaceQueue, MobileApiError, mobileApi } from '@/api/client'
import { EmptyState, FilterPill, ScreenHeader, SectionCard } from '@/components/MinimalPrimitives'
import { useSessionStore } from '@/store/sessionStore'
import { useViewerStore } from '@/store/viewerStore'
import { useTheme } from '@/theme/ThemeProvider'
import { TABULAR_NUMS } from '@/theme/tokens'

const actions = [
  ['맞음', 'confirm'],
  ['대표추가', 'confirm_as_prototype'],
  ['아님', 'reject'],
  ['무시', 'ignore'],
] as const

function load(tab: number) {
  if (tab === 1) return mobileApi.getFaceReviewQueue(100)
  if (tab === 2) return mobileApi.getFaceProposals(40)
  return mobileApi.listPeople()
}

export default function People() {
  const readable = useSessionStore((s) => s.hasScope('people:read'))
  const review = useSessionStore((s) => s.hasScope('people:review'))
  const { colors } = useTheme()
  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScreenHeader title="인물" />
      {readable ? (
        <Directory key={String(review)} review={review} />
      ) : (
        <EmptyState
          title="인물 보기가 잠겨 있습니다"
          subtitle="이 기기에는 인물 조회 권한이 없습니다."
        />
      )}
    </SafeAreaView>
  )
}

function Directory({ review }: { review: boolean }) {
  const tabs = review ? ['등록된 인물', '확인 필요', '대표 얼굴 제안'] : ['등록된 인물']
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
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [data, setData] = useState<Awaited<ReturnType<typeof load>>>()

  useFocusEffect(
    useCallback(() => {
      let active = true
      setLoading(true)
      setError(false)
      load(tab)
        .then((result) => {
          if (active) {
            setData(result)
            setSelectedReviewIds(new Set())
          }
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
    }, [tab, version]),
  )

  React.useEffect(() => {
    // Refresh once when the last card finishes, keeping the other cards editable.
    return faceQueue.subscribe(() => {
      if (!faceQueue.getSnapshot().length) reload()
    })
  }, [faceQueue])

  function queueFace(id: number, action: string, submit: () => Promise<unknown>) {
    if (saveLock.current) return
    const session = faceQueue
    faceQueue.enqueue({
      id, action,
      run: async () => {
        if (session !== getFaceQueue()) return
        await submit()
        if (session !== getFaceQueue()) return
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
      setData(undefined)
      setSelectedReviewIds(new Set())
      reload()
    } catch {
      Alert.alert('변경하지 못했습니다', '연결 상태를 확인하고 다시 시도해 주세요.')
    } finally {
      saveLock.current = false
      setBusy(false)
    }
  }

  function face(id: number | null, size?: number) {
    return (
      <Image
        source={id ? buildMediaImageSource('face', id) : null}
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
    setViewerIds(poolIds.length > 0 ? poolIds : [mediaId])
    router.push(`/viewer/${mediaId}`)
  }

  const reviewItems = data && 'items' in data ? data.items : []
  const allReviewSelected =
    reviewItems.length > 0 && selectedReviewIds.size === reviewItems.length

  const empty =
    data &&
    ('people' in data
      ? !data.people.length
      : 'items' in data
        ? !data.items.length
        : !data.proposals.length)

  return (
    <>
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
                  setSelectedReviewIds(new Set())
                  select(i)
                }
              }}
            />
          ))}
        </ScrollView>
      </View>

      {tab === 1 && reviewItems.length > 0 ? (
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

          <View style={{ flexDirection: 'row', gap: 6 }}>
            <Pressable
              disabled={selectedReviewIds.size === 0 || busy || queued}
              onPress={() =>
                save(() => mobileApi.reviewFacesBatch(Array.from(selectedReviewIds), 'confirm'))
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
                save(() => mobileApi.reviewFacesBatch(Array.from(selectedReviewIds), 'reject'))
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
          </View>
        </View>
      ) : null}

      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, gap: 12, paddingBottom: 32, paddingTop: 6 }}
        refreshControl={
          <RefreshControl refreshing={loading} onRefresh={reload} tintColor={colors.text} />
        }
      >
        {error && <EmptyState title="불러오지 못했습니다" actionLabel="다시 시도" onAction={reload} />}
        {empty && !loading && !error && (
          <EmptyState
            title={['등록된 인물이 없습니다', '확인할 얼굴이 없습니다', '새로운 제안이 없습니다'][tab]}
          />
        )}

        {data && 'people' in data && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: 24 }}>
            {data.people.map((person) => (
              <Pressable
                key={person.id}
                style={{ width: '33.33%', alignItems: 'center', gap: 5 }}
                onPress={() => {
                  openCollection(person.name, { person_id: person.id })
                  router.push('/collection')
                }}
              >
                {face(person.cover_face_id)}
                <Text numberOfLines={1} style={[title, { fontWeight: '600' }]}>
                  {person.name}
                </Text>
                <Text style={detail}>{person.photo_count.toLocaleString()}장</Text>
              </Pressable>
            ))}
          </View>
        )}

        {data &&
          'items' in data &&
          data.items.map((item) => {
            const job = jobs.find((j) => j.id === item.face_id)
            const isChecked = selectedReviewIds.has(item.face_id)
            const reviewPool = Array.from(new Set(data.items.map((r) => r.media_id)))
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
                      onPress={() => queueFace(item.face_id, action, () => mobileApi.reviewFace(item.face_id, action, item.person_id))}
                    />
                  ))}
                </View>
              </SectionCard>
            )
          })}

        {data &&
          'proposals' in data &&
          data.proposals.map((proposal) => {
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
                        }),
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
                      const { processed, skipped } = await mobileApi.ignoreFaceProposal(proposal.face_ids)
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
          })}
      </ScrollView>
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
