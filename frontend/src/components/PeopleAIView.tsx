import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AlertTriangle,
  Check,
  Download,
  Edit3,
  EyeOff,
  GitMerge,
  History,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { faceQueue, proposalPages, proposalSizes } from '../../../packages/shared/faceQueue'
import { ReIDProgress } from './ReIDProgress'
import { PersonPrototypesModal } from './PersonPrototypesModal'
import { useConfirmDialog } from './ConfirmDialog'
import { api, formatEta } from '../api'
import { compareKoreanNames } from '../utils/koSort'
import { isImeComposing } from '../utils/keyboard'
import type {
  AIReadiness,
  AIWorkerStatus,
  EntityFilter,
  EntityType,
  FaceHistoryItem,
  FaceProposal,
  FaceReviewItem,
  MediaFilter,
  PersonItem,
  StorageItem,
} from '../types'

function matchesEntityFilter(entityType: EntityType | undefined, filter: EntityFilter): boolean {
  const et = entityType || 'person'
  if (filter === 'all') return true
  if (filter === 'pet') return et === 'cat' || et === 'dog'
  return et === filter
}

function entityBadgeLabel(entityType: EntityType | undefined): string | null {
  if (entityType === 'cat') return '🐱 고양이'
  if (entityType === 'dog') return '🐶 강아지'
  return null
}

function entityTypeNameKo(entityType: EntityType | undefined): string {
  if (entityType === 'cat') return '고양이'
  if (entityType === 'dog') return '강아지'
  return '사람'
}

function isPetEntity(entityType: EntityType | undefined): boolean {
  return entityType === 'cat' || entityType === 'dog'
}

function isCompatibleEntity(a: EntityType | undefined, b: EntityType | undefined): boolean {
  return isPetEntity(a) === isPetEntity(b)
}

export interface PeopleSnapshot {
  size?: number
  page?: number
  total?: number
  people: PersonItem[]
  proposals: FaceProposal[]
  reviewItems: FaceReviewItem[]
  subTab: SubTab
  entityFilter?: EntityFilter
}

interface Props {
  snapshot?: { current?: PeopleSnapshot }
  aiStatus: AIWorkerStatus
  aiReadiness: AIReadiness
  petEnabled?: boolean
  storages: StorageItem[]
  onRefreshAI: () => void
  onOpenInstallProgress: () => void
  onOpenSettings?: () => void
  onJumpToPerson: (filter: MediaFilter, personName?: string) => void
  onOpenPhoto: (mediaId: number, poolIds?: number[]) => void
  onNotify: (msg: string) => void
}

type SubTab = 'people' | 'proposals' | 'review' | 'history' | 'engine'

const HISTORY_BADGE_MAP: Record<string, { label: string; cls: string }> = {
  label: { label: '대표 지정', cls: 'bg-[#0A84FF]/15 text-[#64B5FF] border-[#0A84FF]/30' },
  review_confirm: { label: '검토 확정', cls: 'bg-[#30D158]/15 text-[#30D158] border-[#30D158]/30' },
  review_prototype: { label: '대표 추가', cls: 'bg-[#0A84FF]/15 text-[#64B5FF] border-[#0A84FF]/30' },
  review_reject: { label: '매칭 해제', cls: 'bg-[#FF9F0A]/15 text-[#FFD60A] border-[#FF9F0A]/30' },
  review_ignore: { label: '얼굴 무시', cls: 'bg-white/[0.08] text-[#AEAEB2] border-white/[0.12]' },
  proposal_ignore: { label: '제안 무시', cls: 'bg-white/[0.08] text-[#AEAEB2] border-white/[0.12]' },
  rename: { label: '이름 변경', cls: 'bg-[#BF5AF2]/15 text-[#DA8FFF] border-[#BF5AF2]/30' },
  group_toggle: { label: '그룹 전환', cls: 'bg-[#64D2FF]/15 text-[#64D2FF] border-[#64D2FF]/30' },
  confirm_prototype_outlier: { label: '동일인 확정', cls: 'bg-[#30D158]/15 text-[#30D158] border-[#30D158]/30' },
}

function formatHistoryTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

// Keep offscreen cards (especially the person selectors) out of the DOM.
function ProposalBlock({ groups, renderCard }: {
  groups: FaceProposal[]
  renderCard: (group: FaceProposal) => React.ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    const el = root.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting),
      { rootMargin: '900px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={root} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
      {groups.map((group) => visible ? renderCard(group) :
        <div key={group.cluster_id} aria-hidden="true" className="h-[214px]" />)}
    </div>
  )
}

function comparePersonNames(a: PersonItem, b: PersonItem): number {
  return compareKoreanNames(a.name, b.name)
}

export function PeopleAIView({
  snapshot,
  aiStatus,
  aiReadiness,
  petEnabled = false,
  storages,
  onRefreshAI,
  onOpenInstallProgress,
  onOpenSettings,
  onJumpToPerson,
  onOpenPhoto,
  onNotify,
}: Props) {
  const [entityFilter, setEntityFilter] = useState<EntityFilter>(
    snapshot?.current?.entityFilter ?? 'all',
  )
  const [subTab, setSubTab] = useState<SubTab>(() => {
    if (snapshot?.current?.subTab) return snapshot.current.subTab
    try {
      const saved = window.sessionStorage.getItem('dasfolio_people_subtab_v1')
      if (saved === 'people' || saved === 'proposals' || saved === 'review' || saved === 'history' || saved === 'engine') {
        return saved
      }
    } catch {
      // ignore storage errors
    }
    return 'people'
  })
  const [people, setPeople] = useState<PersonItem[]>(snapshot?.current?.people ?? [])
  const [proposals, setProposals] = useState<FaceProposal[]>(snapshot?.current?.proposals ?? [])
  const [reviewItems, setReviewItems] = useState<FaceReviewItem[]>(snapshot?.current?.reviewItems ?? [])
  const [loading, setLoading] = useState(false)
  const [proposalsStale, setProposalsStale] = useState(false)
  const proposalsLoadedRef = useRef(false)
  const lastPageKeyRef = useRef<string | null>(null)
  const { confirmAction, dialog: confirmDialog } = useConfirmDialog()
  const [size, setSize] = useState(snapshot?.current?.size ?? 100)
  const [page, setPage] = useState(snapshot?.current?.page ?? 0)
  const [total, setTotal] = useState(snapshot?.current?.total ?? proposals.length)
  const pages = proposalPages(total, size)
  function changePage(nextPage: number, nextSize = size) {
    if (nextPage === page && nextSize === size) return
    loadVersion.current++
    setLoading(true)
    setProposals([])
    setProposalsStale(false)
    setPage(nextPage)
    setSize(nextSize)
  }

  const labelLock = useRef(false)
  const jobs = useSyncExternalStore(faceQueue.subscribe, faceQueue.getSnapshot)
  const queued = jobs.length > 0
  const loadVersion = useRef(0)
  const [operation, setOperation] = useState<string | null>(null)
  const labeling = queued || operation !== null
  async function runOperation(key: string, work: () => Promise<void>) {
    if (labelLock.current || faceQueue.getSnapshot().length) return
    labelLock.current = true
    setOperation(key)
    try {
      await work()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '인물 작업 실패')
    } finally {
      labelLock.current = false
      setOperation(null)
    }
  }
  const [nameInputs, setNameInputs] = useState<Record<number, string>>({})
  const [linkPersonIds, setLinkPersonIds] = useState<Record<number, string>>({})
  const [proposalErrors, setProposalErrors] = useState<Record<number, string>>({})
  const [focusedProposalFaceId, setFocusedProposalFaceId] = useState<number | null>(null)
  const [acHighlightIdx, setAcHighlightIdx] = useState<number>(-1)
  const [editingPersonId, setEditingPersonId] = useState<number | null>(null)
  const [originalName, setOriginalName] = useState('')
  const [editingPersonName, setEditingPersonName] = useState('')
  const [mergeSource, setMergeSource] = useState('')
  const [mergeTarget, setMergeTarget] = useState('')
  const [peopleSort, setPeopleSort] = useState<'count' | 'name'>(() => {
    try {
      return window.localStorage.getItem('dasfolio_people_sort') === 'name' ? 'name' : 'count'
    } catch {
      return 'count'
    }
  })
  const peopleSortedByName = useMemo(() => [...people].sort(comparePersonNames), [people])
  const filteredPeople = useMemo(
    () => people.filter((p) => matchesEntityFilter(p.entity_type, entityFilter)),
    [people, entityFilter],
  )
  const filteredPeopleSortedByName = useMemo(
    () => [...filteredPeople].sort(comparePersonNames),
    [filteredPeople],
  )
  const displayedPeople = useMemo(() => {
    if (peopleSort === 'name') return filteredPeopleSortedByName
    return [...filteredPeople].sort((a, b) => {
      if (b.photo_count !== a.photo_count) return b.photo_count - a.photo_count
      return comparePersonNames(a, b)
    })
  }, [filteredPeople, peopleSort, filteredPeopleSortedByName])
  const hasAnyPets = useMemo(
    () =>
      petEnabled ||
      (aiStatus.total_pets ?? 0) > 0 ||
      (aiStatus.named_pets_count ?? 0) > 0 ||
      people.some((p) => p.entity_type === 'cat' || p.entity_type === 'dog'),
    [petEnabled, aiStatus.total_pets, aiStatus.named_pets_count, people],
  )
  const mergeSourceEntityType = useMemo(() => {
    if (!mergeSource) return null
    const found = people.find((p) => String(p.id) === mergeSource)
    return found ? (found.entity_type || 'person') : null
  }, [mergeSource, people])
  const mergeTargetCandidates = useMemo(
    () =>
      mergeSourceEntityType
        ? filteredPeopleSortedByName.filter(
            (p) =>
              isCompatibleEntity(p.entity_type, mergeSourceEntityType) &&
              String(p.id) !== mergeSource,
          )
        : filteredPeopleSortedByName,
    [filteredPeopleSortedByName, mergeSourceEntityType, mergeSource],
  )

  const changePeopleSort = (mode: 'count' | 'name') => {
    setPeopleSort(mode)
    try {
      window.localStorage.setItem('dasfolio_people_sort', mode)
    } catch {
      // ignore storage errors
    }
  }
  const [selectedReviewIds, setSelectedReviewIds] = useState<Set<number>>(new Set())
  const [reviewLoading, setReviewLoading] = useState(false)
  const [dismissedGroupIds, setDismissedGroupIds] = useState<Set<number>>(new Set())
  const [inspectingPersonId, setInspectingPersonId] = useState<number | null>(null)
  const batchReviewing = operation?.startsWith('batch:') ?? false

  const groupModeCandidates = useMemo(
    () => people.filter((p) => !p.is_group && p.suggest_group_mode && !dismissedGroupIds.has(p.id)),
    [people, dismissedGroupIds],
  )

  const [historyItems, setHistoryItems] = useState<FaceHistoryItem[]>([])
  const [historyTotal, setHistoryTotal] = useState(0)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyPersonFilter, setHistoryPersonFilter] = useState<string>('')
  const [hideUndoneHistory, setHideUndoneHistory] = useState(false)

  const [runMode, setRunMode] = useState<'both' | 'face' | 'scene' | 'pet'>('both')
  const [scopeStorageId, setScopeStorageId] = useState<string>('')
  const [scopeYear, setScopeYear] = useState<string>('')

  const [refreshing, setRefreshing] = useState(false)
  const [paused, setPaused] = useState(false)
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    if (snapshot) snapshot.current = { people, proposals, reviewItems, subTab, size, page, total, entityFilter }
    try {
      window.sessionStorage.setItem('dasfolio_people_subtab_v1', subTab)
    } catch {
      // ignore storage errors
    }
  }, [snapshot, people, proposals, reviewItems, subTab, size, page, total, entityFilter])

  function changeEntityFilter(next: EntityFilter) {
    if (next === entityFilter || operation !== null || labeling) return
    loadVersion.current++
    setLoading(true)
    setReviewLoading(true)
    setProposals([])
    setProposalsStale(false)
    setProposalErrors({})
    setReviewItems([])
    setSelectedReviewIds(new Set())
    setPage(0)
    setMergeSource('')
    setMergeTarget('')
    setEntityFilter(next)
  }

  useEffect(() => () => {
    loadVersion.current++
    clearTimeout(retry.current)
  }, [])

  async function loadAll(opts?: { includeProposals?: boolean }) {
    const includeProposals = opts?.includeProposals ?? true
    clearTimeout(retry.current)
    const version = ++loadVersion.current
    const current = () => version === loadVersion.current && !faceQueue.getSnapshot().length
    if (includeProposals) setLoading(true)
    setReviewLoading(true)
    let retries = 0
    async function loadProposals() {
      const result =
        entityFilter === 'all'
          ? await api.getFaceProposals(0.56, size, page * size)
          : await api.getFaceProposals(0.56, size, page * size, entityFilter)
      if (!current()) return
      proposalsLoadedRef.current = true
      setProposalsStale(false)
      const count = result.total ?? result.proposals.length
      setTotal(count)
      const last = proposalPages(count, size) - 1
      if (page > last) {
        changePage(last)
        return
      }
      setProposals(result.proposals)
      const deferred = !!result.paused || (!!result.refreshing && retries >= 10)
      setPaused(deferred)
      setRefreshing(!!result.refreshing && !deferred)
      if (result.refreshing && !deferred) {
        retries++
        retry.current = setTimeout(() => {
          if (current()) void loadProposals().catch(() => {
            if (current()) {
              setRefreshing(false)
              onNotify('대표 얼굴 제안을 갱신하지 못했습니다.')
            }
          })
        }, Math.min(retries * 1000, 5000))
      }
      return result
    }
    try {
      // Render each tab as soon as its response arrives.
      const [peopleResult, proposalResult] = await Promise.all([
        api.listPeople('all').then((result) => {
          if (current()) setPeople(result.people)
          return result
        }),
        includeProposals ? loadProposals() : Promise.resolve(undefined),
        api.getFaceReviewQueue(entityFilter).then(({ items }) => {
          if (!current()) return
          setReviewItems(items)
          const valid = new Set(items.map((r) => r.face_id))
          setSelectedReviewIds((prev) => new Set([...prev].filter((id) => valid.has(id))))
        }),
      ])
      if (includeProposals && current() && peopleResult.people.length && proposalResult &&
          !proposalResult.refreshing && !proposalResult.paused && !proposalResult.proposals.length) {
        setSubTab((tab) => tab === 'proposals' ? 'people' : tab)
      }
    } catch {
      if (current()) onNotify('인물 목록을 새로 불러오지 못했습니다.')
    } finally {
      if (version === loadVersion.current) {
        if (includeProposals) setLoading(false)
        setReviewLoading(false)
      }
    }
  }

  async function loadHistory() {
    setHistoryLoading(true)
    try {
      const res = await api.getFaceHistory({
        limit: 200,
        person_id: historyPersonFilter ? Number(historyPersonFilter) : null,
        include_undone: !hideUndoneHistory,
      })
      setHistoryItems(res.items)
      setHistoryTotal(res.total)
    } catch {
      onNotify('작업 내역을 불러오지 못했습니다.')
    } finally {
      setHistoryLoading(false)
    }
  }

  useEffect(() => {
    if (subTab === 'history') {
      void loadHistory()
    }
  }, [subTab, historyPersonFilter, hideUndoneHistory])

  function handleUndoHistory(item: FaceHistoryItem) {
    return runOperation(`undo:${item.id}`, async () => {
      const res = await api.undoFaceHistory(item.id)
      onNotify(
        res.reid_queued
          ? `작업을 되돌렸습니다. Re-ID가 백그라운드에서 재매칭됩니다.`
          : `작업을 되돌렸습니다.`,
      )
      await Promise.all([loadHistory(), loadAll()])
      onRefreshAI()
    })
  }

  useEffect(() => {
    if (queued || labelLock.current) return
    const pageKey = `${size}:${page}:${entityFilter}`
    const pageOrInitial = !proposalsLoadedRef.current || lastPageKeyRef.current !== pageKey
    lastPageKeyRef.current = pageKey
    if (pageOrInitial) {
      void loadAll({ includeProposals: true })
    } else {
      // Keep the proposals list stable in-place while the user is labeling; only refresh people/review silently.
      setProposalsStale(true)
      void loadAll({ includeProposals: false })
    }
  }, [queued, size, page, entityFilter, aiStatus.state, aiStatus.named_people_count, aiStatus.named_pets_count,
    aiStatus.reid?.state === 'completed' ? aiStatus.reid.revision : 0])
  const reidRunning = aiStatus.reid?.state === 'running'
  const reidQueued = aiStatus.reid?.state === 'queued'
  const pendingReidChanges = aiStatus.reid?.pending_changes ?? 0
  const matching = reidRunning

  const isRunning =
    aiStatus.state === 'running' ||
    aiStatus.state === 'loading_models' ||
    aiStatus.state === 'pausing'

  const canRunSelectedMode =
    !aiReadiness.any_busy &&
    (runMode === 'both'
      ? aiReadiness.all_ready
      : runMode === 'face'
        ? aiReadiness.face.ready
        : runMode === 'pet'
          ? Boolean(aiReadiness.pet?.ready && petEnabled)
          : aiReadiness.scene.ready)

  function queueFace(
    id: number,
    action: string,
    work: () => Promise<void>,
    onFail?: (msg: string) => void,
  ) {
    if (labelLock.current) return
    if (reidRunning) {
      const msg = '인물 일괄 매칭이 진행 중입니다. 완료 후(약 3~6초) 추가 지정할 수 있습니다.'
      onFail?.(msg)
      onNotify(msg)
      return
    }
    faceQueue.enqueue({
      id, action,
      run: async () => {
        await work()
        setProposals((prev) => {
          const next = prev.filter((p) => p.representative_face_id !== id)
          if (next.length !== prev.length) {
            setTotal((t) => Math.max(0, t - 1))
          }
          return next
        })
        setProposalErrors((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
        setProposalsStale(true)
        setReviewItems((prev) => prev.filter((r) => r.face_id !== id))
        setSelectedReviewIds((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
        if (faceQueue.getSnapshot().length === 1) onRefreshAI()
      },
      fail: (error) => {
        if (faceQueue.getSnapshot().length === 1) onRefreshAI()
        const msg = error instanceof Error ? error.message : '인물 처리 실패'
        onFail?.(msg)
        onNotify(msg)
      },
    })
  }

  function handleLabelProposal(prop: FaceProposal) {
    const faceId = prop.representative_face_id
    const selectedPid = linkPersonIds[faceId]
    const typedName = (nameInputs[faceId] || '').trim()
    const setCardError = (msg: string | null) => {
      setProposalErrors((prev) => {
        if (!msg) {
          if (!(faceId in prev)) return prev
          const next = { ...prev }
          delete next[faceId]
          return next
        }
        return { ...prev, [faceId]: msg }
      })
    }
    if (!selectedPid && !typedName) {
      const msg = '새 이름을 입력하거나 기존 항목을 선택해 주세요.'
      setCardError(msg)
      onNotify(msg)
      return
    }
    setCardError(null)
    queueFace(
      faceId,
      'label',
      async () => {
        const res = await api.labelFace({
          face_id: faceId,
          name: selectedPid ? undefined : typedName,
          person_id: selectedPid ? Number(selectedPid) : undefined,
          add_as_prototype: true,
          background_reid: true,
          cluster_face_ids: isPetEntity(prop.entity_type) ? prop.face_ids : undefined,
        })
        if (res?.suggest_group_mode) {
          const targetLabel = res.person_name || typedName || '해당 인물'
          onNotify(
            `'${targetLabel}'에 서로 다른 여러 명의 얼굴이 감지되었습니다. 그룹(여러 명) 모드를 켜면 단체사진까지 정확히 매칭됩니다.`,
          )
          setDismissedGroupIds((prev) => {
            if (!prev.has(res.person_id)) return prev
            const next = new Set(prev)
            next.delete(res.person_id)
            return next
          })
          setPeople((prev) =>
            prev.map((p) =>
              p.id === res.person_id
                ? { ...p, suggest_group_mode: true, suggest_group_reason: res.suggest_group_reason ?? 'divergent_prototypes' }
                : p,
            ),
          )
        } else if (res?.entity_type && prop.entity_type && res.entity_type !== prop.entity_type) {
          const totalCorrected = 1 + (res.corrected_cluster_count ?? 0)
          onNotify(
            `'${res.person_name || typedName}'에 추가하며 ${entityTypeNameKo(prop.entity_type)} → ${entityTypeNameKo(res.entity_type)} 종을 자동 교정했습니다 (${totalCorrected}건 · 일괄 매칭 대기 중).`,
          )
        } else {
          onNotify('대표 얼굴을 저장했습니다. (10분 유휴 시 자동 일괄 매칭 · 상단 버튼으로 즉시 실행 가능)')
        }
        setNameInputs((m) => ({ ...m, [faceId]: '' }))
        setLinkPersonIds((m) => ({ ...m, [faceId]: '' }))
      },
      (msg) => setCardError(msg),
    )
  }

  function handleReviewAction(
    faceId: number,
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
    expectedPerson?: number,
  ) {
    queueFace(faceId, action, async () => {
      await api.reviewFace(faceId, action, expectedPerson)
      onNotify({
        confirm_as_prototype: '대표 얼굴을 추가했습니다. (유휴 시 자동 일괄 매칭 · 상단 버튼으로 즉시 실행 가능)',
        confirm: '인물 태그를 확정했습니다.',
        reject: '매칭을 해제했습니다.',
        ignore: '해당 얼굴을 무시 처리했습니다.',
      }[action])
    })
  }

  async function handleFlushReID() {
    if (reidRunning || operation === 'reid') return
    await faceQueue.waitUntilIdle()
    if (reidQueued) {
      await runOperation('reid', async () => {
        await api.flushReIDNow()
        onNotify('인물 일괄 매칭을 즉시 시작했습니다.')
        onRefreshAI()
      })
      return
    }
    await runOperation('reid', async () => {
      const res = await api.runReID()
      onNotify(
        `인물 일괄 매칭 완료 (확정 ${res.reid.auto_confirmed} · 확인 필요 ${res.reid.needs_review})`,
      )
      await loadAll()
      onRefreshAI()
    })
  }

  async function handleBatchReviewAction(
    action: 'confirm' | 'confirm_as_prototype' | 'reject' | 'ignore',
  ) {
    if (selectedReviewIds.size === 0 || batchReviewing) return
    if (reidRunning) {
      onNotify('인물 일괄 매칭이 진행 중입니다. 완료 후 다시 시도해 주세요.')
      return
    }
    if (labelLock.current || faceQueue.getSnapshot().length) return
    labelLock.current = true
    setOperation(`batch:${action}`)
    try {
      const ids = Array.from(selectedReviewIds)
      const expected = action === 'ignore' ? Object.fromEntries(
        reviewItems.filter(item => selectedReviewIds.has(item.face_id)).map(item => [item.face_id, item.person_id]),
      ) : undefined
      const res = await api.reviewFacesBatch(ids, action, expected)
      setSelectedReviewIds(new Set())
      onNotify(
        action === 'confirm'
          ? `선택한 ${res.processed}건의 인물 태그를 일괄 확정했습니다.`
          : action === 'confirm_as_prototype'
            ? `${res.processed}건을 대표 얼굴로 추가했습니다. Re-ID는 백그라운드에서 진행됩니다.`
            : action === 'reject'
              ? `${res.processed}건의 매칭을 일괄 해제했습니다.`
              : `${res.processed}건을 일괄 무시 처리했습니다.`,
      )
      await loadAll()
      onRefreshAI()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '일괄 검토 처리 실패')
    } finally {
      labelLock.current = false
      setOperation(null)
    }
  }

  function savePersonName(id: number) {
    const name = editingPersonName.trim()
    if (!name) return
    return runOperation(`rename:${id}`, async () => {
      await api.updatePerson(id, { name, expected_name: originalName })
      setEditingPersonId(null)
      await loadAll()
    })
  }

  function togglePersonGroup(person: PersonItem) {
    const nextGroup = !person.is_group
    return runOperation(`group:${person.id}`, async () => {
      await api.updatePerson(person.id, { is_group: nextGroup })
      onNotify(
        nextGroup
          ? `'${person.name}'을(를) 그룹(여러 명) 모드로 전환했습니다. (상단 일괄 매칭 또는 10분 유휴 시 재매칭)`
          : `'${person.name}'을(를) 일반(1인) 모드로 전환했습니다. (상단 일괄 매칭 또는 10분 유휴 시 재매칭)`,
      )
      await loadAll()
      onRefreshAI()
    })
  }

  function enableAllSuggestedGroups(targets: PersonItem[]) {
    if (targets.length === 0) return
    return runOperation('group:bulk', async () => {
      let converted = 0
      let failed = 0
      try {
        for (const person of targets) {
          try {
            await api.updatePerson(person.id, { is_group: true })
            converted += 1
          } catch {
            failed += 1
          }
        }
        if (failed > 0 && converted > 0) {
          onNotify(`${converted}개 그룹 모드 전환 완료, ${failed}개 실패했습니다.`)
        } else if (failed > 0) {
          onNotify(`그룹 모드 전환에 실패했습니다. (${failed}건)`)
        } else {
          onNotify(
            `${converted}개 항목을 그룹(여러 명) 모드로 전환했습니다. 상단 「인물 일괄 매칭」을 누르면 바로 재매칭됩니다.`,
          )
        }
      } finally {
        await loadAll()
        onRefreshAI()
      }
    })
  }

  async function handleMerge() {
    if (!mergeSource || !mergeTarget || mergeSource === mergeTarget) {
      onNotify('서로 다른 두 인물을 선택해 주세요.')
      return
    }
    try {
      await api.mergePeople(Number(mergeSource), Number(mergeTarget))
      setMergeSource('')
      setMergeTarget('')
      onNotify('두 인물을 병합하고 Re-ID를 재실행했습니다.')
      await loadAll()
      onRefreshAI()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '병합 실패')
    }
  }

  const facePct =
    aiStatus.total_eligible > 0
      ? Math.round((aiStatus.face_done_count / aiStatus.total_eligible) * 1000) / 10
      : 0
  const scenePct =
    aiStatus.total_eligible > 0
      ? Math.round((aiStatus.scene_done_count / aiStatus.total_eligible) * 1000) / 10
      : 0

  function renderProposal(prop: FaceProposal) {
    const fid = prop.representative_face_id
    const job = jobs.find((j) => j.id === fid)
    const pending = !!job || operation !== null
    const waiting = job && jobs[0] !== job
    const proposalPoolIds =
      prop.media_ids && prop.media_ids.length > 0
        ? prop.media_ids
        : Array.from(
            new Set([prop.representative_media_id, ...prop.samples.map((s) => s.media_id)]),
          )
    return (
      <div
        key={prop.cluster_id}
        className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4 space-y-3"
      >
        <div className="flex items-start gap-3">
          <img loading="lazy" decoding="async"
            src={prop.crop_url}
            alt="대표 얼굴"
            onClick={() => onOpenPhoto(prop.representative_media_id, proposalPoolIds)}
            className="w-16 h-16 rounded-full object-cover bg-[#111113] border border-white/[0.12] cursor-pointer hover:opacity-90 transition shrink-0"
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center justify-between text-xs gap-1.5">
              <span className="font-semibold text-[#F5F5F7] inline-flex items-center gap-1.5">
                {entityBadgeLabel(prop.entity_type) && (
                  <span className="px-1.5 py-0.5 rounded bg-[#FF9F0A]/15 text-[#FFD60A] text-[10px] font-medium">
                    {entityBadgeLabel(prop.entity_type)}
                  </span>
                )}
                유사 {prop.entity_type === 'cat' || prop.entity_type === 'dog' ? '개체' : '얼굴'} {prop.count}건
              </span>
              <span className="text-[11px] text-[#636366] tabular-nums">
                품질 {(prop.quality_score * 100).toFixed(0)}
              </span>
            </div>
            <div className="flex gap-1 overflow-x-auto">
              {prop.samples.slice(1, 6).map((s) => (
                <img loading="lazy" decoding="async"
                  key={s.face_id}
                  src={s.crop_url}
                  alt="샘플"
                  onClick={() => onOpenPhoto(s.media_id, proposalPoolIds)}
                  className="w-7 h-7 rounded-full object-cover bg-[#111113] cursor-pointer opacity-80 hover:opacity-100"
                />
              ))}
            </div>
          </div>
        </div>

        <div className="space-y-2">
          {(() => {
            const propEntityType = prop.entity_type || 'person'
            const compatiblePeople = peopleSortedByName
              .filter((p) => isCompatibleEntity(p.entity_type, propEntityType))
              .sort((a, b) => {
                const aSame = (a.entity_type || 'person') === propEntityType ? 0 : 1
                const bSame = (b.entity_type || 'person') === propEntityType ? 0 : 1
                if (aSame !== bSame) return aSame - bSame
                return comparePersonNames(a, b)
              })
            const rawInput = nameInputs[fid] || ''
            const trimmedQuery = rawInput.normalize('NFC').trim().toLowerCase()
            const linkedPerson = linkPersonIds[fid]
              ? compatiblePeople.find((p) => String(p.id) === linkPersonIds[fid])
              : undefined
            const matchedOtherPet =
              !linkedPerson && isPetEntity(propEntityType) && trimmedQuery.length > 0
                ? compatiblePeople.find(
                    (p) =>
                      (p.entity_type || 'person') !== propEntityType &&
                      p.name.normalize('NFC').trim().toLowerCase() === trimmedQuery,
                  )
                : undefined
            const speciesCorrectionTarget =
              linkedPerson && (linkedPerson.entity_type || 'person') !== propEntityType
                ? linkedPerson
                : matchedOtherPet
            const crossSpeciesConflict =
              !linkedPerson && trimmedQuery.length > 0
                ? people.find(
                    (p) =>
                      !isCompatibleEntity(p.entity_type, propEntityType) &&
                      p.name.normalize('NFC').trim().toLowerCase() === trimmedQuery,
                  )
                : undefined
            const alertId = proposalErrors[fid]
              ? `proposal-error-${fid}`
              : crossSpeciesConflict
                ? `proposal-conflict-${fid}`
                : undefined
            const clearCardError = () => {
              setProposalErrors((prev) => {
                if (!(fid in prev)) return prev
                const next = { ...prev }
                delete next[fid]
                return next
              })
            }
            const suggestions =
              focusedProposalFaceId === fid && trimmedQuery.length > 0 && !linkedPerson
                ? [
                    ...compatiblePeople.filter((p) =>
                      p.name.normalize('NFC').toLowerCase().startsWith(trimmedQuery),
                    ),
                    ...compatiblePeople.filter(
                      (p) =>
                        !p.name.normalize('NFC').toLowerCase().startsWith(trimmedQuery) &&
                        p.name.normalize('NFC').toLowerCase().includes(trimmedQuery),
                    ),
                  ].slice(0, 8)
                : []
            const selectSuggestion = (person: PersonItem) => {
              setNameInputs((m) => ({ ...m, [fid]: person.name }))
              setLinkPersonIds((m) => ({ ...m, [fid]: String(person.id) }))
              clearCardError()
              setFocusedProposalFaceId(null)
              setAcHighlightIdx(-1)
            }
            return (
              <div className="space-y-1.5">
              <div className="relative">
                <input
                  disabled={pending || reidRunning}
                  value={rawInput}
                  onFocus={() => {
                    setFocusedProposalFaceId(fid)
                    setAcHighlightIdx(-1)
                  }}
                  onBlur={() => {
                    setFocusedProposalFaceId((cur) => (cur === fid ? null : cur))
                    setAcHighlightIdx(-1)
                  }}
                  onChange={(e) => {
                    const nextVal = e.target.value
                    setNameInputs((m) => ({ ...m, [fid]: nextVal }))
                    setLinkPersonIds((m) => ({ ...m, [fid]: '' }))
                    clearCardError()
                    setFocusedProposalFaceId(fid)
                    setAcHighlightIdx(-1)
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (suggestions.length > 0) {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault()
                        setAcHighlightIdx((i) => (i + 1) % suggestions.length)
                        return
                      }
                      if (e.key === 'ArrowUp') {
                        e.preventDefault()
                        setAcHighlightIdx((i) => (i <= 0 ? suggestions.length - 1 : i - 1))
                        return
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        setFocusedProposalFaceId(null)
                        setAcHighlightIdx(-1)
                        return
                      }
                      if (e.key === 'Enter' && acHighlightIdx >= 0 && suggestions[acHighlightIdx]) {
                        e.preventDefault()
                        selectSuggestion(suggestions[acHighlightIdx])
                        return
                      }
                    }
                    if (e.key === 'Enter') handleLabelProposal(prop)
                  }}
                  placeholder={
                    propEntityType === 'cat'
                      ? '고양이 이름 입력'
                      : propEntityType === 'dog'
                        ? '강아지 이름 입력'
                        : '인물 이름 입력'
                  }
                  aria-invalid={Boolean(proposalErrors[fid] || crossSpeciesConflict)}
                  aria-describedby={alertId}
                  autoComplete="off"
                  className={`w-full rounded-lg bg-[#111113] border px-3 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none ${
                    proposalErrors[fid]
                      ? 'border-[#FF453A]/70 focus:border-[#FF453A]'
                      : crossSpeciesConflict
                        ? 'border-[#FF9F0A]/70 focus:border-[#FF9F0A]'
                        : linkedPerson
                          ? 'border-[#30D158]/60 pr-7'
                          : 'border-white/[0.09] focus:border-[#0A84FF]'
                  }`}
                />
                {linkedPerson && (
                  <button
                    type="button"
                    onClick={() => {
                      setLinkPersonIds((m) => ({ ...m, [fid]: '' }))
                      setNameInputs((m) => ({ ...m, [fid]: '' }))
                      clearCardError()
                    }}
                    title="연결된 기존 인물 해제"
                    aria-label="연결된 인물 해제"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[#30D158] hover:text-white"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
                {suggestions.length > 0 && (
                  <div
                    role="listbox"
                    aria-label="인물 자동완성"
                    className="absolute left-0 right-0 top-full mt-1 z-30 max-h-52 overflow-y-auto rounded-lg border border-white/[0.14] bg-[#16161A] shadow-2xl divide-y divide-white/[0.05]"
                  >
                    {suggestions.map((person, idx) => {
                      const highlighted = idx === acHighlightIdx
                      return (
                        <button
                          key={person.id}
                          type="button"
                          role="option"
                          aria-selected={highlighted}
                          onMouseDown={(e) => {
                            e.preventDefault()
                            selectSuggestion(person)
                          }}
                          className={`w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left text-xs transition ${
                            highlighted
                              ? 'bg-[#0A84FF]/25 text-white'
                              : 'text-[#E5E5EA] hover:bg-white/[0.08]'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            {person.crop_url ? (
                              <img
                                src={person.crop_url}
                                alt=""
                                className="w-5 h-5 rounded-full object-cover bg-[#111113] shrink-0"
                              />
                            ) : (
                              <span className="w-5 h-5 rounded-full bg-white/[0.08] flex items-center justify-center shrink-0">
                                <Users className="w-3 h-3 text-[#636366]" />
                              </span>
                            )}
                            <span className="font-medium truncate">
                              {person.entity_type === 'cat' ? '🐱 ' : person.entity_type === 'dog' ? '🐶 ' : ''}
                              {person.name}
                            </span>
                            {person.is_group && (
                              <span className="px-1 py-0.2 rounded bg-[#BF5AF2]/20 text-[#DA8FFF] text-[9px] shrink-0">
                                그룹
                              </span>
                            )}
                          </span>
                          <span className="text-[10px] text-[#98989D] tabular-nums shrink-0">
                            대표 {person.prototype_count} · {person.photo_count.toLocaleString()}장
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
              {speciesCorrectionTarget && !crossSpeciesConflict && !proposalErrors[fid] && (
                <p className="rounded-lg border border-[#0A84FF]/30 bg-[#0A84FF]/10 px-2.5 py-1.5 text-[11px] text-[#64B5FF] leading-snug">
                  {prop.count > 1 ? `지정 시 이 묶음 ${prop.count}건이 ` : '지정 시 '}
                  {entityTypeNameKo(propEntityType)} →{' '}
                  <span className="font-semibold">{entityTypeNameKo(speciesCorrectionTarget.entity_type)}</span>
                  로 자동 교정되어 &lsquo;{speciesCorrectionTarget.name}&rsquo;에 추가됩니다.
                </p>
              )}
              {crossSpeciesConflict && !proposalErrors[fid] && (
                <div
                  id={`proposal-conflict-${fid}`}
                  role="alert"
                  className="rounded-lg border border-[#FF9F0A]/35 bg-[#FF9F0A]/10 px-2.5 py-1.5 text-[11px] text-[#FFD60A] space-y-1"
                >
                  <p className="leading-snug">
                    &lsquo;{crossSpeciesConflict.name}&rsquo;은(는) 이미{' '}
                    <span className="font-semibold">{entityTypeNameKo(crossSpeciesConflict.entity_type)}</span>
                    ({crossSpeciesConflict.photo_count.toLocaleString()}장)으로 등록되어 있습니다. 다른 이름을 입력하거나 기존 항목의 이름을 변경·삭제한 뒤 지정해 주세요.
                  </p>
                  <button
                    type="button"
                    disabled={pending || labeling}
                    onClick={() => {
                      if (operation !== null || labeling) return
                      if (entityFilter !== 'all') changeEntityFilter('all')
                      setSubTab('people')
                    }}
                    className="text-[10px] font-medium text-[#64B5FF] hover:underline disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    등록된 목록으로 이동 →
                  </button>
                </div>
              )}
              {proposalErrors[fid] && (
                <div
                  id={`proposal-error-${fid}`}
                  role="alert"
                  className="rounded-lg border border-[#FF453A]/40 bg-[#FF453A]/12 px-2.5 py-1.5 text-[11px] text-[#FF8A80] flex items-start gap-1.5"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#FF453A]" />
                  <span className="leading-snug flex-1">{proposalErrors[fid]}</span>
                </div>
              )}
              </div>
            )
          })()}
          {(() => {
            const propEntityType = prop.entity_type || 'person'
            const compatiblePeople = peopleSortedByName
              .filter((p) => isCompatibleEntity(p.entity_type, propEntityType))
              .sort((a, b) => {
                const aSame = (a.entity_type || 'person') === propEntityType ? 0 : 1
                const bSame = (b.entity_type || 'person') === propEntityType ? 0 : 1
                if (aSame !== bSame) return aSame - bSame
                return comparePersonNames(a, b)
              })
            if (compatiblePeople.length === 0) return null
            return (
              <select
                disabled={pending || reidRunning}
                value={linkPersonIds[fid] || ''}
                onChange={(e) => {
                  const nextId = e.target.value
                  setLinkPersonIds((m) => ({ ...m, [fid]: nextId }))
                  setProposalErrors((prev) => {
                    if (!(fid in prev)) return prev
                    const next = { ...prev }
                    delete next[fid]
                    return next
                  })
                  if (nextId) {
                    const found = compatiblePeople.find((p) => String(p.id) === nextId)
                    setNameInputs((m) => ({ ...m, [fid]: found ? found.name : '' }))
                  }
                }}
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-xs text-[#D1D1D6]"
              >
                <option value="">
                  {propEntityType === 'person'
                    ? '또는 기존 인물 대표 얼굴로 추가...'
                    : '또는 기존 반려동물 대표 사진으로 추가...'}
                </option>
                {compatiblePeople.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.entity_type === 'cat' ? '🐱 ' : p.entity_type === 'dog' ? '🐶 ' : ''}
                    {p.name} (대표 {p.prototype_count})
                  </option>
                ))}
              </select>
            )
          })()}
          <div className="flex gap-1.5">
            <button
              disabled={pending || reidRunning}
              aria-busy={job?.action === 'label'}
              title={reidRunning ? '인물 일괄 매칭이 완료된 후 추가 지정할 수 있습니다.' : undefined}
              onClick={() => handleLabelProposal(prop)}
              className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-[#0A84FF] enabled:hover:bg-[#0071E3] disabled:bg-[#56565B] disabled:cursor-not-allowed text-white text-xs font-medium"
            >
              {job?.action === 'label' ? (
                <><Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /> {waiting ? '대기 중' : '처리 중…'}</>
              ) : reidRunning ? (
                <><Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /> 일괄 매칭 중…</>
              ) : (
                <><Check className="w-3.5 h-3.5" /> 지정 & Re-ID</>
              )}
            </button>
            <button
              disabled={pending || reidRunning}
              onClick={() => queueFace(fid, 'ignore', async () => {
                const { processed, skipped } = await api.ignoreFaceProposal(prop.face_ids)
                onNotify(`유사 얼굴 ${processed}건 무시 완료` +
                  (skipped ? ` · 상태가 바뀐 ${skipped}건 제외` : ''))
              })}
              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-[#D1D1D6] hover:text-white text-xs disabled:opacity-50"
              title={`유사 얼굴 ${prop.count}건 전체 무시`}
            >
              {job?.action === 'ignore' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <EyeOff className="w-3.5 h-3.5" />}
              전체 무시
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="max-w-6xl mx-auto w-full px-7 py-6 pb-20 space-y-6">
      {/* Quiet Header */}
      <header className="flex flex-wrap items-end justify-between gap-4 pb-3 border-b border-white/[0.07]">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#F5F5F7]">
            인물 · AI
          </h1>
          <p className="text-xs text-[#98989D] mt-1">
            {aiStatus.hardware?.face.accelerator || 'CoreML ANE'} · 얼굴 {facePct.toFixed(0)}% · 장면{' '}
            {scenePct.toFixed(0)}% · 등록 인물 {aiStatus.named_people_count}명
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isRunning ? (
            <button
              onClick={() =>
                api
                  .pauseAI()
                  .then(onRefreshAI)
                  .catch((e) => onNotify(e instanceof Error ? e.message : 'AI 일시정지 실패'))
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.09] hover:bg-white/[0.14] text-[#F5F5F7] text-xs font-medium"
            >
              <Pause className="w-3.5 h-3.5" />
              일시정지
            </button>
          ) : (
            <>
              {aiStatus.state === 'paused' && (
                <button
                  disabled={matching}
                  onClick={() =>
                    api
                      .resumeAI()
                      .then(onRefreshAI)
                      .catch((e) => onNotify(e instanceof Error ? e.message : 'AI 재개 실패'))
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium"
                >
                  <Play className="w-3.5 h-3.5" />
                  이어서 분석
                </button>
              )}
              <button
                disabled={!canRunSelectedMode || matching}
                title={
                  canRunSelectedMode
                    ? 'AI 분석 시작'
                    : 'AI 모델 설치 및 업데이트 완료 후 사용할 수 있습니다.'
                }
                onClick={() =>
                  api
                    .startAI({
                      mode: runMode,
                      storage_id: scopeStorageId ? Number(scopeStorageId) : null,
                      year: scopeYear ? Number(scopeYear) : null,
                    })
                    .then(() => {
                      onNotify('독립 AI 분석을 시작했습니다.')
                      onRefreshAI()
                    })
                    .catch((e) => onNotify(e instanceof Error ? e.message : 'AI 시작 실패'))
                }
                className="px-3.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-35 disabled:cursor-not-allowed text-white text-xs font-medium transition"
              >
                AI 분석 시작
              </button>
            </>
          )}
          <button
            disabled={labeling || matching || !(aiReadiness.face.ready || Boolean(aiReadiness.pet?.ready)) || aiReadiness.any_busy}
            onClick={() => void handleFlushReID()}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg disabled:opacity-35 disabled:cursor-not-allowed text-xs font-medium transition ${
              reidQueued
                ? 'bg-[#FF9F0A]/20 hover:bg-[#FF9F0A]/30 border border-[#FF9F0A]/45 text-[#FFD60A]'
                : 'bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA]'
            }`}
          >
            <RefreshCw className={operation === 'reid' || reidRunning ? 'w-3.5 h-3.5 animate-spin' : 'w-3.5 h-3.5'} />
            {operation === 'reid' || reidRunning
              ? '일괄 매칭 중…'
              : reidQueued && pendingReidChanges > 0
                ? `인물 일괄 매칭 (${pendingReidChanges}건)`
                : '인물 일괄 매칭'}
          </button>

          {!aiReadiness.all_ready && (
            <div className="relative group">
              <button
                disabled={aiReadiness.any_busy}
                onClick={async () => {
                  onOpenInstallProgress()
                  if (!aiReadiness.any_busy) {
                    try {
                      await api.installAIModels('both')
                      onNotify('AI 모델 1회성 설치를 시작했습니다.')
                      onRefreshAI()
                    } catch (e) {
                      onNotify(e instanceof Error ? e.message : 'AI 모델 설치 시작 실패')
                    }
                  }
                }}
                title="1회성으로 동작됩니다. 최초 1회 다운로드 후 오프라인으로 동작합니다."
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 disabled:opacity-45 text-[#409CFF] text-xs font-medium transition"
              >
                {aiReadiness.any_busy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                {aiReadiness.any_busy ? '설치/업데이트 중' : 'AI 모델 설치'}
              </button>
              <div className="pointer-events-none opacity-0 group-hover:opacity-100 transition absolute right-0 top-full mt-2 w-60 rounded-lg border border-white/[0.12] bg-[#232328] px-3 py-2 text-[11px] text-[#E5E5EA] shadow-xl z-30">
                1회성으로 동작됩니다. 최초 1회 설치 완료 후 버튼이 사라지고 오프라인으로 동작합니다.
              </div>
            </div>
          )}
        </div>
      </header>

      <ReIDProgress status={aiStatus.reid} onRunNow={() => void handleFlushReID()} busy={operation === 'reid'} />

      {groupModeCandidates.length > 0 && (
        <div
          role="region"
          aria-label="그룹 모드 전환 추천"
          className="rounded-xl border border-[#FF9F0A]/35 bg-[#FF9F0A]/10 px-4 py-3 space-y-2.5 text-xs"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-0.5 min-w-0">
              <div className="font-medium text-[#FFD60A] inline-flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 shrink-0" />
                서로 다른 여러 명의 얼굴이 함께 등록된 항목 {groupModeCandidates.length}건 감지
              </div>
              <p className="text-[11px] text-[#E5E5EA]/85">
                1인 모드에서는 평균 희석과 같은 사진 1인 제한으로 중복 제안이 반복될 수 있습니다.{' '}
                <strong className="text-white">그룹(여러 명) 모드</strong>를 켜면 단체사진까지 정확히 매칭됩니다.
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {groupModeCandidates.length >= 2 && (
                <button
                  type="button"
                  disabled={labeling || reidRunning}
                  onClick={() => void enableAllSuggestedGroups(groupModeCandidates)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#FF9F0A] hover:bg-[#FFB340] disabled:opacity-45 text-[#111113] font-semibold transition"
                >
                  {operation === 'group:bulk' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Users className="w-3.5 h-3.5" />
                  )}
                  모두 그룹 모드로 전환 ({groupModeCandidates.length}건)
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  setDismissedGroupIds((prev) => {
                    const next = new Set(prev)
                    for (const p of groupModeCandidates) next.add(p.id)
                    return next
                  })
                }
                aria-label="그룹 모드 추천 닫기"
                className="p-1 rounded text-[#98989D] hover:text-white hover:bg-white/[0.08] transition"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {groupModeCandidates.map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={labeling || reidRunning}
                onClick={() => void togglePersonGroup(p)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[#FF9F0A]/40 bg-[#1B1B1F]/80 hover:bg-[#FF9F0A]/20 disabled:opacity-45 text-[#F5F5F7] transition"
              >
                {operation === `group:${p.id}` ? (
                  <Loader2 className="w-3 h-3 animate-spin text-[#FFD60A]" />
                ) : (
                  <Users className="w-3 h-3 text-[#FFD60A]" />
                )}
                <span className="font-medium">{p.name}</span>
                <span className="text-[10px] text-[#FFD60A]">그룹 켜기</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {/* Live Progress Strip */}
      {isRunning && (
        <div className="rounded-xl border border-white/[0.08] bg-[#1B1B1F] p-3.5 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-[#F5F5F7] font-medium">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0A84FF]" />
              {aiStatus.stage_label}
            </span>
            <span className="text-[#98989D] tabular-nums">
              {aiStatus.percent.toFixed(1)}% ({aiStatus.processed}/{aiStatus.total})
              {aiStatus.eta_seconds != null ? ` · ${formatEta(aiStatus.eta_seconds)}` : ''}
            </span>
          </div>
          <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
            <div
              className="h-full bg-[#0A84FF] transition-all duration-300"
              style={{ width: `${Math.max(3, aiStatus.percent)}%` }}
            />
          </div>
        </div>
      )}

      {/* macOS Segmented Sub-Tabs + Entity Filter */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center rounded-lg bg-white/[0.06] p-[2px] text-xs">
          {(
            [
              ['people', `등록된 ${entityFilter === 'pet' ? '반려동물' : '인물'} (${filteredPeople.length})`],
              ['proposals', `${entityFilter === 'pet' ? '대표 반려동물 제안' : '대표 얼굴 제안'} (${total.toLocaleString()})`],
              ['review', `확인 필요 (${reviewItems.length})`],
              ['history', '작업 내역'],
              ['engine', '분석 범위 · 제어'],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              onClick={() => {
                setSubTab(k)
                if (k === 'proposals' && proposalsStale && !queued && !labelLock.current) {
                  void loadAll({ includeProposals: true })
                }
              }}
              className={`px-3 py-1.5 rounded-[6px] transition ${
                subTab === k
                  ? 'bg-white/[0.14] text-white font-medium shadow-sm'
                  : 'text-[#98989D] hover:text-[#F5F5F7]'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>

        {hasAnyPets && (
          <div
            role="group"
            aria-label="인물·반려동물 필터"
            className="inline-flex items-center rounded-lg bg-white/[0.05] border border-white/[0.08] p-[2px] text-xs"
          >
            {(
              [
                ['all', '전체'],
                ['person', '사람'],
                ['pet', '🐾 반려동물'],
              ] as const
            ).map(([fk, flbl]) => (
              <button
                key={fk}
                type="button"
                aria-pressed={entityFilter === fk}
                disabled={operation !== null || labeling}
                onClick={() => changeEntityFilter(fk)}
                className={`px-2.5 py-1 rounded-[6px] transition disabled:opacity-45 disabled:cursor-not-allowed ${
                  entityFilter === fk
                    ? fk === 'pet'
                      ? 'bg-[#FF9F0A]/25 text-[#FFD60A] font-medium'
                      : 'bg-[#0A84FF] text-white font-medium'
                    : 'text-[#98989D] hover:text-white'
                }`}
              >
                {flbl}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Proposals */}
      {subTab === 'proposals' && (
        <section>
          <div className="mb-3 flex flex-wrap items-center gap-3 text-xs text-[#B9B9C0]">
            <label className="flex items-center gap-2">페이지당 제안
              <select className="rounded-lg bg-white/10 px-2 py-1.5 text-white"
                disabled={operation !== null} value={size} onChange={(event) => changePage(0, Number(event.target.value))}>
                {proposalSizes.map((n) => <option key={n} value={n}>{n.toLocaleString()}개</option>)}
              </select>
            </label>
            <span>현재 제안 {total.toLocaleString()}개</span>
            <button
              type="button"
              disabled={loading || operation !== null || queued}
              onClick={() => void loadAll({ includeProposals: true })}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border transition disabled:opacity-40 ${
                proposalsStale
                  ? 'bg-[#0A84FF]/20 border-[#0A84FF]/45 text-[#64B5FF] hover:bg-[#0A84FF]/30 font-medium'
                  : 'bg-white/[0.06] border-white/[0.09] text-[#E5E5EA] hover:bg-white/[0.12]'
              }`}
              title="최신 Re-ID 결과를 반영해 제안 목록을 새로 정렬합니다"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              {proposalsStale ? '새 제안 반영 · 새로고침' : '목록 새로고침'}
            </button>
            <button className="ml-auto disabled:opacity-40" disabled={operation !== null || !page}
              onClick={() => changePage(page - 1)}>이전</button>
            <span className="tabular-nums">{page + 1} / {pages}</span>
            <button className="disabled:opacity-40" disabled={operation !== null || page + 1 >= pages}
              onClick={() => changePage(page + 1)}>다음</button>
          </div>
          {loading && !proposals.length && <div role="status" className="text-xs">제안 불러오는 중…</div>}
          {refreshing && <div role="status" className="mb-2 text-xs text-[#98989D]">대표 얼굴 제안 갱신 중…</div>}
          {paused && <button className="text-xs text-[#0A84FF]" onClick={() => void loadAll({ includeProposals: true })}>제안 갱신 대기 중 · 다시 확인</button>}
          {proposals.length === 0 && (loading || refreshing || paused) ? null : proposals.length === 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-10 text-center text-xs text-[#636366]">
              제안할 미분류 대표 얼굴이 없습니다. 상단의 「AI 분석 시작」으로 얼굴 임베딩을 먼저 추출해 주세요.
            </div>
          ) : (
            <div className="space-y-3.5">
              {Array.from({ length: Math.ceil(proposals.length / 12) }, (_, block) => (
                <ProposalBlock key={block} groups={proposals.slice(block * 12, block * 12 + 12)}
                  renderCard={renderProposal} />
              ))}
            </div>
          )}
        </section>
      )}

      {/* People Grid (Apple Photos People Circles) */}
      {subTab === 'people' && (
        <section className="space-y-5">
          {filteredPeople.length > 0 && (
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              {filteredPeople.length >= 2 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <GitMerge className="w-3.5 h-3.5 text-[#98989D]" />
                  <span className="text-[#98989D]">동일 개체 병합</span>
                  <select
                    aria-label="합칠 인물"
                    value={mergeSource}
                    onChange={(e) => {
                      const nextSrc = e.target.value
                      setMergeSource(nextSrc)
                      if (nextSrc && mergeTarget) {
                        const s = people.find((p) => String(p.id) === nextSrc)
                        const t = people.find((p) => String(p.id) === mergeTarget)
                        if (s && t && !isCompatibleEntity(s.entity_type, t.entity_type)) {
                          setMergeTarget('')
                        }
                      }
                    }}
                    className="rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1 text-[#F5F5F7]"
                  >
                    <option value="">합칠 대상...</option>
                    {filteredPeopleSortedByName.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.entity_type === 'cat' ? '🐱 ' : p.entity_type === 'dog' ? '🐶 ' : ''}
                        {p.name} ({p.photo_count})
                      </option>
                    ))}
                  </select>
                  <span className="text-[#636366]">→</span>
                  <select
                    aria-label="대상 인물"
                    value={mergeTarget}
                    onChange={(e) => setMergeTarget(e.target.value)}
                    className="rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1 text-[#F5F5F7]"
                  >
                    <option value="">대상 선택...</option>
                    {mergeTargetCandidates.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.entity_type === 'cat' ? '🐱 ' : p.entity_type === 'dog' ? '🐶 ' : ''}
                        {p.name} ({p.photo_count})
                      </option>
                    ))}
                  </select>
                  <button
                    disabled={labeling || reidRunning}
                    onClick={() => runOperation('merge', handleMerge)}
                    className="px-3 py-1 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] font-medium disabled:opacity-45"
                  >
                    {operation === 'merge' ? '병합 중…' : '병합'}
                  </button>
                </div>
              ) : (
                <div />
              )}

              <div className="inline-flex items-center gap-1 rounded-lg bg-[#111113] border border-white/[0.08] p-0.5">
                <button
                  type="button"
                  aria-pressed={peopleSort === 'count'}
                  onClick={() => changePeopleSort('count')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
                    peopleSort === 'count'
                      ? 'bg-[#0A84FF] text-white'
                      : 'text-[#98989D] hover:text-white'
                  }`}
                >
                  사진 많은 순
                </button>
                <button
                  type="button"
                  aria-pressed={peopleSort === 'name'}
                  onClick={() => changePeopleSort('name')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
                    peopleSort === 'name'
                      ? 'bg-[#0A84FF] text-white'
                      : 'text-[#98989D] hover:text-white'
                  }`}
                >
                  이름순 (ㄱㄴㄷ)
                </button>
              </div>
            </div>
          )}

          {filteredPeople.length === 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-10 text-center text-xs text-[#636366]">
              {entityFilter === 'pet'
                ? '등록된 반려동물이 없습니다. 설정에서 고양이/강아지 인식을 켜고 분석한 뒤 「대표 제안」에서 이름을 지정해 주세요.'
                : '등록된 인물이 없습니다. 「대표 제안」에서 이름을 지정해 주세요.'}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-6 pt-2">
              {displayedPeople.map((p) => (
                <div key={p.id} className="group flex flex-col items-center text-center gap-2">
                  <div
                    onClick={() => onJumpToPerson({ person_id: p.id, stack_pairs: true }, p.name)}
                    className={`relative w-28 h-28 rounded-full overflow-hidden bg-[#1C1C20] border cursor-pointer transition ${
                      p.entity_type === 'cat' || p.entity_type === 'dog'
                        ? 'border-[#FF9F0A]/45 group-hover:border-[#FFD60A]'
                        : 'border-white/[0.1] group-hover:border-[#0A84FF]'
                    }`}
                  >
                    {p.crop_url ? (
                      <img loading="lazy" decoding="async" src={p.crop_url} alt={p.name} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-[#636366]">
                        <Users className="w-8 h-8" />
                      </div>
                    )}
                    {entityBadgeLabel(p.entity_type) && (
                      <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded-full bg-black/75 backdrop-blur-sm text-[9px] text-[#FFD60A] font-medium">
                        {p.entity_type === 'cat' ? '🐱' : '🐶'}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0 w-full">
                    {editingPersonId === p.id ? (
                      <div className="flex items-center gap-1">
                        <input
                          autoFocus
                          aria-label="새 인물 이름" maxLength={100}
                          value={editingPersonName}
                          onChange={(e) => setEditingPersonName(e.target.value)}
                          disabled={labeling}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return
                            if (e.key === 'Enter') void savePersonName(p.id)
                            else if (e.key === 'Escape') setEditingPersonId(null)
                          }}
                          className="min-w-0 w-full rounded bg-[#111113] border border-[#0A84FF] px-1.5 py-0.5 text-xs text-white text-center"
                        />
                        <button
                          type="button"
                          disabled={labeling || !editingPersonName.trim()}
                          onClick={() => savePersonName(p.id)}
                          className="p-1 rounded bg-[#0A84FF] disabled:bg-[#56565B] text-white shrink-0"
                          title="저장"
                        >
                          {operation === `rename:${p.id}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => onJumpToPerson({ person_id: p.id, stack_pairs: true }, p.name)}
                        className="font-medium text-[13px] text-[#F5F5F7] hover:text-[#0A84FF] truncate block w-full"
                      >
                        {p.name}
                      </button>
                    )}
                    <div className="flex flex-wrap items-center justify-center gap-1 text-[11px] text-[#636366] tabular-nums">
                      <span>{p.photo_count.toLocaleString()}장 ·</span>
                      <button
                        type="button"
                        onClick={() => setInspectingPersonId(p.id)}
                        title="등록된 대표 얼굴 목록을 보고 유사도가 낮은 오지정 얼굴을 점검합니다."
                        className="hover:text-[#F5F5F7] underline decoration-white/20 underline-offset-2 transition"
                      >
                        대표 {p.prototype_count}
                      </button>
                      {!p.is_group && (p.outlier_prototype_count ?? 0) > 0 && (
                        <button
                          type="button"
                          onClick={() => setInspectingPersonId(p.id)}
                          title="평균 얼굴과 유사도가 확연히 다른 대표 얼굴이 감지되었습니다. 클릭해 확인하세요."
                          className="inline-flex items-center gap-0.5 rounded bg-[#FF9F0A]/20 border border-[#FF9F0A]/40 px-1.5 py-0.5 text-[10px] font-medium text-[#FFD60A] hover:bg-[#FF9F0A]/30 transition"
                        >
                          <AlertTriangle className="w-2.5 h-2.5" />
                          의심 {p.outlier_prototype_count}건
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {(p.entity_type || 'person') === 'person' && (
                      <button
                        type="button"
                        aria-pressed={Boolean(p.is_group)}
                        disabled={labeling || reidRunning || editingPersonId === p.id}
                        onClick={() => togglePersonGroup(p)}
                        title={
                          p.is_group
                            ? '그룹(여러 명) 모드 켜짐 — 클릭하면 일반 1인 모드로 전환합니다.'
                            : p.suggest_group_mode
                              ? '서로 다른 여러 명의 얼굴이 감지되었습니다 — 클릭해 그룹(여러 명) 모드로 전환하세요.'
                              : '현재 1인 모드 — 여러 사람을 한 이름에 묶는 경우 클릭해 그룹 모드로 전환하세요.'
                        }
                        className={`flex items-center gap-1 px-2 py-1 rounded text-xs transition disabled:opacity-50 ${
                          p.is_group
                            ? 'bg-[#0A84FF]/20 border border-[#0A84FF]/45 text-[#64B5FF] hover:bg-[#0A84FF]/30'
                            : p.suggest_group_mode
                              ? 'bg-[#FF9F0A]/20 border border-[#FF9F0A]/45 text-[#FFD60A] hover:bg-[#FF9F0A]/30'
                              : 'bg-white/[0.06] text-[#98989D] hover:text-white hover:bg-white/[0.12]'
                        }`}
                      >
                        {operation === `group:${p.id}` ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : p.is_group ? (
                          <Check className="w-3.5 h-3.5" />
                        ) : (
                          <Users className="w-3.5 h-3.5" />
                        )}
                        {p.is_group ? '그룹' : p.suggest_group_mode ? '그룹 추천' : '1인'}
                      </button>
                    )}
                    <button
                      disabled={labeling || reidRunning}
                      onClick={() => {
                        if (editingPersonId === p.id) return setEditingPersonId(null)
                        setOriginalName(p.name)
                        setEditingPersonId(p.id)
                        setEditingPersonName(p.name)
                      }}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-white/[0.06] text-xs text-[#64B5FF] hover:bg-white/[0.12] disabled:opacity-50"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      {editingPersonId === p.id ? '취소' : '이름 수정'}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const ok = await confirmAction({
                          title: '인물 라벨 삭제',
                          message: `'${p.name}' 인물 라벨을 삭제할까요?`,
                          confirmLabel: '삭제',
                          destructive: true,
                        })
                        if (!ok) return
                        try {
                          await api.deletePerson(p.id)
                          await loadAll()
                          onRefreshAI()
                        } catch (e) {
                          onNotify(e instanceof Error ? e.message : '인물 삭제 실패')
                        }
                      }}
                      className="p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-[#FF453A] disabled:opacity-45"
                      disabled={labeling || reidRunning || editingPersonId === p.id}
                      title="삭제"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Needs Review Queue */}
      {subTab === 'review' && (
        <section className="space-y-3">
          {reviewItems.length === 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-10 text-center text-xs text-[#98989D]">
              확인 대기 중인 애매한 매칭이 없습니다.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-[#1B1B1F] px-4 py-2.5 text-xs">
                <label className="inline-flex items-center gap-2 cursor-pointer select-none text-[#E5E5EA]">
                  <input
                    type="checkbox"
                    checked={selectedReviewIds.size > 0 && selectedReviewIds.size === reviewItems.length}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedReviewIds(new Set(reviewItems.map((r) => r.face_id)))
                      } else {
                        setSelectedReviewIds(new Set())
                      }
                    }}
                    className="accent-[#0A84FF] w-3.5 h-3.5"
                  />
                  <span>
                    전체 선택 ({selectedReviewIds.size}/{reviewItems.length})
                  </span>
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={selectedReviewIds.size === 0 || labeling || reviewLoading}
                    onClick={() => handleBatchReviewAction('confirm')}
                    className="px-2.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-35 text-white text-xs font-medium inline-flex items-center gap-1 transition"
                  >
                    {operation === 'batch:confirm' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                    선택 일괄 맞음 ({selectedReviewIds.size})
                  </button>
                  <button
                    type="button"
                    disabled={selectedReviewIds.size === 0 || labeling || reviewLoading}
                    onClick={() => handleBatchReviewAction('confirm_as_prototype')}
                    className="px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-35 text-[#F5F5F7] text-xs inline-flex items-center gap-1 transition"
                  >
                    {operation === 'batch:confirm_as_prototype' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Star className="w-3.5 h-3.5" />}
                    일괄 대표추가
                  </button>
                  <button
                    type="button"
                    disabled={selectedReviewIds.size === 0 || labeling || reviewLoading}
                    onClick={() => handleBatchReviewAction('reject')}
                    className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] disabled:opacity-35 text-[#98989D] hover:text-white text-xs inline-flex items-center gap-1 transition"
                  >
                    {operation === 'batch:reject' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
                    일괄 아님
                  </button>
                  <button
                    type="button"
                    disabled={selectedReviewIds.size === 0 || labeling || reviewLoading}
                    onClick={() => handleBatchReviewAction('ignore')}
                    className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] disabled:opacity-35 text-[#636366] hover:text-white text-xs inline-flex items-center gap-1 transition"
                  >
                    {operation === 'batch:ignore' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <EyeOff className="w-3.5 h-3.5" />}
                    일괄 무시
                  </button>
                </div>
              </div>

              <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.07] bg-[#1B1B1F] overflow-hidden">
                {reviewItems.map((it) => {
                  const job = jobs.find((j) => j.id === it.face_id)
                  const isChecked = selectedReviewIds.has(it.face_id)
                  const reviewPoolIds = Array.from(new Set(reviewItems.map((r) => r.media_id)))
                  return (
                    <div
                      key={it.face_id}
                      className={`px-4 py-3.5 flex flex-wrap items-center justify-between gap-4 transition ${
                        isChecked ? 'bg-[#0A84FF]/[0.07]' : 'hover:bg-white/[0.02]'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <input
                          type="checkbox"
                          disabled={!!job}
                          checked={isChecked}
                          onChange={(e) => {
                            setSelectedReviewIds((prev) => {
                              const next = new Set(prev)
                              if (e.target.checked) next.add(it.face_id)
                              else next.delete(it.face_id)
                              return next
                            })
                          }}
                          className="accent-[#0A84FF] w-4 h-4 shrink-0 cursor-pointer"
                        />
                        <img loading="lazy" decoding="async"
                          src={it.face_crop_url}
                          alt="후보 얼굴"
                          onClick={() => onOpenPhoto(it.media_id, reviewPoolIds)}
                          className="w-14 h-14 rounded-full object-cover bg-[#111113] cursor-pointer border border-white/[0.14] shrink-0"
                        />
                        <span className="text-[#636366] text-xs">≈</span>
                        {it.person_crop_url && (
                          <img loading="lazy" decoding="async"
                            src={it.person_crop_url}
                            alt={it.person_name}
                            className="w-12 h-12 rounded-full object-cover bg-[#111113] border border-white/[0.08] shrink-0"
                          />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            {(it.entity_type === 'cat' || it.entity_type === 'dog') && (
                              <span className="px-1.5 py-0.5 rounded bg-[#FF9F0A]/20 border border-[#FF9F0A]/35 text-[10px] text-[#FFD60A] shrink-0">
                                {entityBadgeLabel(it.entity_type)}
                              </span>
                            )}
                            <span className="font-semibold text-[13px] text-[#F5F5F7] truncate">
                              {it.person_name}?
                            </span>
                            {(it.duplicate_count ?? 1) > 1 && (
                              <span className="px-1.5 py-0.5 rounded bg-white/[0.08] text-[10px] text-[#AEAEB2] shrink-0 tabular-nums">
                                동일 사진 {it.duplicate_count}건 묶음
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-[#98989D] tabular-nums">
                            유사도 {(it.match_score * 100).toFixed(1)}%
                            {it.margin_score != null ? ` · 마진 ${(it.margin_score * 100).toFixed(1)}%` : ''}
                          </div>
                          <div className="text-[10px] text-[#636366] truncate">{it.filename}</div>
                          {job && <span role="status">{job === jobs[0] ? '처리 중…' : '대기 중'}</span>}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          disabled={!!job || operation !== null}
                          onClick={() => handleReviewAction(it.face_id, 'confirm', it.person_id)}
                          className="disabled:opacity-50 disabled:cursor-not-allowed px-2.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium inline-flex items-center gap-1"
                        >
                          {job?.action === 'confirm' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                          맞음
                        </button>
                        <button
                          disabled={!!job || operation !== null}
                          onClick={() => handleReviewAction(it.face_id, 'confirm_as_prototype', it.person_id)}
                          className="disabled:opacity-50 disabled:cursor-not-allowed px-2.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-xs inline-flex items-center gap-1"
                          title="확정 + 대표 얼굴로 추가"
                        >
                          {job?.action === 'confirm_as_prototype' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Star className="w-3.5 h-3.5" />}
                          대표추가
                        </button>
                        <button
                          disabled={!!job || operation !== null}
                          onClick={() => handleReviewAction(it.face_id, 'reject', it.person_id)}
                          className="disabled:opacity-50 disabled:cursor-not-allowed px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#98989D] hover:text-white text-xs"
                        >
                          {job?.action === 'reject' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          disabled={!!job || operation !== null}
                          onClick={() => handleReviewAction(it.face_id, 'ignore', it.person_id)}
                          className="disabled:opacity-50 disabled:cursor-not-allowed px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-[#D1D1D6] hover:text-white text-xs inline-flex items-center gap-1"
                          title="무시"
                        >
                          {job?.action === 'ignore' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <EyeOff className="w-3.5 h-3.5" />}
                          무시
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </section>
      )}

      {/* Re-ID Action History & Undo */}
      {subTab === 'history' && (
        <section className="space-y-3 text-xs">
          <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <History className="w-4 h-4 text-[#64B5FF]" />
              <span className="font-medium text-[#F5F5F7]">
                인물 · Re-ID 작업 내역 ({historyTotal.toLocaleString()}건)
              </span>
              <select
                aria-label="인물 필터"
                value={historyPersonFilter}
                onChange={(e) => setHistoryPersonFilter(e.target.value)}
                className="rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1 text-[#F5F5F7]"
              >
                <option value="">전체 인물</option>
                {peopleSortedByName.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <label className="inline-flex items-center gap-1.5 text-[#98989D] cursor-pointer">
                <input
                  type="checkbox"
                  checked={hideUndoneHistory}
                  onChange={(e) => setHideUndoneHistory(e.target.checked)}
                  className="accent-[#0A84FF]"
                />
                취소된 내역 숨기기
              </label>
            </div>
            <button
              type="button"
              disabled={historyLoading}
              onClick={() => void loadHistory()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] disabled:opacity-40"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${historyLoading ? 'animate-spin' : ''}`} />
              새로고침
            </button>
          </div>

          {historyLoading && historyItems.length === 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-10 text-center text-[#8E8E93]">
              작업 내역을 불러오는 중…
            </div>
          ) : historyItems.length === 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-10 text-center text-[#636366]">
              표시할 작업 내역이 없습니다.
            </div>
          ) : (
            <div className="space-y-2">
              {historyItems.map((it) => {
                const badge = HISTORY_BADGE_MAP[it.action_type] ?? {
                  label: it.action_type,
                  cls: 'bg-white/[0.08] text-[#D1D1D6] border-white/[0.12]',
                }
                const isUndone = Boolean(it.undone_at)
                return (
                  <div
                    key={it.id}
                    className={`rounded-xl border bg-[#1B1B1F] px-3.5 py-2.5 flex items-center justify-between gap-3 transition ${
                      isUndone ? 'border-white/[0.04] opacity-55' : 'border-white/[0.07]'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      {it.face_crop_url ? (
                        <button
                          type="button"
                          onClick={() => it.primary_media_id && onOpenPhoto(it.primary_media_id)}
                          disabled={!it.primary_media_id}
                          title={it.primary_media_id ? '원본 사진 열기' : undefined}
                          className="w-11 h-11 rounded-full overflow-hidden bg-[#111113] border border-white/[0.1] shrink-0 hover:border-[#0A84FF] disabled:cursor-default"
                        >
                          <img
                            loading="lazy"
                            decoding="async"
                            src={it.face_crop_url}
                            alt={it.person_name || '얼굴'}
                            className="w-full h-full object-cover"
                          />
                        </button>
                      ) : (
                        <div className="w-11 h-11 rounded-full bg-[#111113] border border-white/[0.08] flex items-center justify-center text-[#636366] shrink-0">
                          <Users className="w-5 h-5" />
                        </div>
                      )}
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium ${badge.cls}`}>
                            {badge.label}
                          </span>
                          <span className={`font-medium text-[#F5F5F7] truncate ${isUndone ? 'line-through' : ''}`}>
                            {it.summary}
                          </span>
                        </div>
                        <div className="text-[11px] text-[#8E8E93] flex flex-wrap items-center gap-2 tabular-nums">
                          <span>{formatHistoryTime(it.created_at)}</span>
                          {it.filename && (
                            <span className="truncate max-w-[260px] text-[#636366]" title={it.filename}>
                              · {it.filename}
                            </span>
                          )}
                          {it.undone_at && (
                            <span className="text-[#FF9F0A]">· 취소됨 ({formatHistoryTime(it.undone_at)})</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="shrink-0">
                      {isUndone ? (
                        <span className="inline-flex items-center px-2.5 py-1 rounded-lg bg-white/[0.04] text-[#636366] text-[11px]">
                          취소 완료
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={labeling}
                          onClick={() => handleUndoHistory(it)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF9F0A]/15 hover:bg-[#FF9F0A]/25 border border-[#FF9F0A]/30 text-[#FFD60A] font-medium transition disabled:opacity-45"
                        >
                          {operation === `undo:${it.id}` ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="w-3.5 h-3.5" />
                          )}
                          되돌리기
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}

      {/* Scope & Engine Controls */}
      {subTab === 'engine' && (
        <section className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-5 space-y-4 text-xs">
          <div className="space-y-1">
            <h2 className="font-semibold text-[13px] text-[#F5F5F7]">우선 범위 AI 분석</h2>
            <p className="text-[#98989D]">
              특정 DAS나 연도부터 먼저 분석할 수 있습니다. 로컬 썸네일이 있으면 DAS 미연결 시에도 분석이 이어집니다.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-[#98989D]">분석 엔진</span>
              <select
                value={runMode}
                onChange={(e) => setRunMode(e.target.value as 'both' | 'face' | 'scene' | 'pet')}
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-2 text-[#F5F5F7]"
              >
                <option value="both">얼굴 Re-ID + SigLIP 2 함께</option>
                <option value="face">얼굴 Re-ID만</option>
                <option value="scene">SigLIP 2 장면 · 피처만</option>
                <option value="pet">🐾 반려동물 감지 · 개체 Re-ID만</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">대상 DAS</span>
              <select
                value={scopeStorageId}
                onChange={(e) => setScopeStorageId(e.target.value)}
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-2 text-[#F5F5F7]"
              >
                <option value="">전체</option>
                {storages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">우선 연도</span>
              <input
                value={scopeYear}
                onChange={(e) => setScopeYear(e.target.value.replace(/[^0-9]/g, ''))}
                placeholder="예: 2025 (비우면 최신순 전체)"
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366]"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              disabled={isRunning || loading || !canRunSelectedMode}
              onClick={() =>
                api
                  .startAI({
                    mode: runMode,
                    storage_id: scopeStorageId ? Number(scopeStorageId) : null,
                    year: scopeYear ? Number(scopeYear) : null,
                  })
                  .then(() => {
                    onNotify('선택 범위로 AI 분석을 시작했습니다.')
                    onRefreshAI()
                  })
                  .catch((e) => onNotify(e instanceof Error ? e.message : 'AI 시작 실패'))
              }
              className="px-4 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-35 disabled:cursor-not-allowed text-white font-medium"
            >
              이 조건으로 실행
            </button>
            {runMode === 'pet' && !petEnabled && onOpenSettings && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="px-3 py-2 rounded-lg bg-[#FF9F0A]/15 hover:bg-[#FF9F0A]/25 border border-[#FF9F0A]/35 text-[#FFD60A] font-medium"
              >
                설정에서 고양이·강아지 선택하기 →
              </button>
            )}
          </div>
        </section>
      )}
      {confirmDialog}
      {inspectingPersonId !== null && (
        <PersonPrototypesModal
          key={inspectingPersonId}
          personId={inspectingPersonId}
          allPeople={people}
          reidRunning={reidRunning}
          onClose={() => setInspectingPersonId(null)}
          onOpenPhoto={onOpenPhoto}
          onChanged={() => {
            void loadAll({ includeProposals: false })
            onRefreshAI()
          }}
          onNotify={onNotify}
        />
      )}
    </div>
  )
}
