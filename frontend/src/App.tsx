import { Component, type ErrorInfo, type ReactNode, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Calendar,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Download,
  EyeOff,
  Film,
  Flag,
  Folder,
  FolderOpen,
  FolderTree,
  HardDrive,
  Hash,
  Heart,
  Image as ImageIcon,
  Layers,
  LayoutDashboard,
  Link2,
  Loader2,
  MapPin,
  Maximize2,
  Minus,
  Pencil,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { api, formatBytes, formatDuration } from './api'
import { isImeComposing } from './utils/keyboard'
import { subscribeSharedEvents, type SharedEventSubscription } from './utils/sharedEvents'
import { AddStorageModal } from './components/AddStorageModal'
import { AIInstallProgressModal } from './components/AIInstallProgressModal'
import { FooterStatusBar } from './components/FooterStatusBar'
import { FolderTreeView, type PickedFolderMap } from './components/FolderTreeView'
import { PublicShareModal } from './components/PublicShareModal'
import { SelfDiagnosticModal } from './components/SelfDiagnosticModal'
import { TimelineDateScrubber } from './components/TimelineDateScrubber'
import { buildJumpCursor, type ScrubberStop, type TimelineBucket } from './utils/timelineScrubber'
import { compareKoreanNames } from './utils/koSort'
import { filterAlbumsByQuery } from './utils/albumFilter'
import {
  createNavHistory,
  describeNavEntry,
  isBrowserNavPayload,
  jumpNavHistoryByEntryId,
  recordNavHistory,
  stepNavHistory,
  type BrowserNavHistoryPayload,
  type NavHistoryEntry,
  type NavHistoryState,
} from './utils/navHistory'
import type { PeopleSnapshot } from './components/PeopleAIView'

const AuditView = lazy(() => import('./components/AuditView').then((m) => ({ default: m.AuditView })))
import { useConfirmDialog } from './components/ConfirmDialog'
const DashboardView = lazy(() => import('./components/DashboardView').then((m) => ({ default: m.DashboardView })))
const DetailModal = lazy(() => import('./components/DetailModal').then((m) => ({ default: m.DetailModal })))
const MapPlacesView = lazy(() => import('./components/MapPlacesView').then((m) => ({ default: m.MapPlacesView })))
const PeopleAIView = lazy(() => import('./components/PeopleAIView').then((m) => ({ default: m.PeopleAIView })))
const PublicSharesView = lazy(() => import('./components/PublicSharesView').then((m) => ({ default: m.PublicSharesView })))
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })))

function LazyViewFallback() {
  return (
    <div className="flex-1 flex items-center justify-center py-24 text-xs text-[#8E8E93]">
      <Loader2 className="w-4 h-4 animate-spin mr-2 text-[#0A84FF]" />
      화면을 불러오는 중...
    </div>
  )
}

export class LazyErrorBoundary extends Component<
  { children: ReactNode; overlay?: boolean; onDismiss?: () => void },
  { hasError: boolean }
> {
  state = { hasError: false }
  static getDerivedStateFromError() {
    return { hasError: true }
  }
  componentDidCatch(_err: Error, _info: ErrorInfo) {
    // Error captured by boundary fallback
  }
  render() {
    if (this.state.hasError) {
      const content = (
        <div className="flex flex-col items-center justify-center gap-3 py-24 text-xs text-[#8E8E93]">
          <p>화면을 불러오는 중 오류가 발생했습니다.</p>
          <div className="flex items-center gap-2">
            {this.props.onDismiss && (
              <button
                type="button"
                onClick={() => {
                  this.setState({ hasError: false })
                  this.props.onDismiss?.()
                }}
                className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] font-medium"
              >
                닫기
              </button>
            )}
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-3 py-1.5 rounded-lg bg-[#0A84FF] text-white font-medium"
            >
              새로고침
            </button>
          </div>
        </div>
      )
      if (this.props.overlay) {
        return (
          <div className="fixed inset-0 z-50 bg-[#0A0A0C]/90 backdrop-blur-xl flex items-center justify-center">
            {content}
          </div>
        )
      }
      return <div className="flex-1 flex items-center justify-center">{content}</div>
    }
    return this.props.children
  }
}
import type {
  AIReadiness,
  AIWorkerStatus,
  Album,
  DirectoryEntry,
  IndexerStatus,
  MediaFilter,
  MediaItem,
  MobileBackupActivity,
  NavTab,
  SettingsPayload,
  SmartCategory,
  StorageItem,
  SystemDiagnosticsReport,
} from './types'

const INITIAL_STATUS: IndexerStatus = {
  state: 'idle',
  job_id: null,
  job_type: null,
  storage_id: null,
  storage_name: null,
  stage_label: '대기 중',
  total: 0,
  processed: 0,
  failed: 0,
  percent: 0,
  items_per_sec: 0,
  eta_seconds: null,
  current_file: null,
  message: null,
  last_completed_at: null,
  total_library_items: 0,
  total_failed_items: 0,
}

const INITIAL_AI_STATUS: AIWorkerStatus = {
  state: 'idle',
  mode: 'both',
  stage_label: 'AI 분석 대기 중',
  total: 0,
  processed: 0,
  failed: 0,
  faces_found: 0,
  tags_added: 0,
  percent: 0,
  items_per_sec: 0,
  eta_seconds: null,
  current_file: null,
  message: null,
  total_eligible: 0,
  face_done_count: 0,
  scene_done_count: 0,
  total_faces: 0,
  named_people_count: 0,
  needs_review_count: 0,
}

const INITIAL_AI_READINESS: AIReadiness = {
  face: {
    model_id: 'buffalo_l',
    installed: false,
    disk_bytes: 0,
    op_state: 'idle',
    target_model_id: null,
    message: null,
    ready: false,
  },
  scene: {
    model_id: 'google/siglip2-base-patch16-256',
    installed: false,
    disk_bytes: 0,
    op_state: 'idle',
    target_model_id: null,
    message: null,
    ready: false,
  },
  any_ready: false,
  all_ready: false,
  any_busy: false,
}

const MEDIA_TYPE_ORDER = ['photo', 'raw', 'video'] as const
type SingleMediaType = (typeof MEDIA_TYPE_ORDER)[number]
const MEDIA_TYPE_LABELS: Record<SingleMediaType, string> = {
  photo: '사진',
  raw: 'RAW',
  video: '동영상',
}

function parseMediaTypes(value?: string): SingleMediaType[] {
  if (!value) return []
  const set = new Set<SingleMediaType>()
  for (const part of value.split(',')) {
    const t = part.trim().toLowerCase()
    if (t === 'photo' || t === 'raw' || t === 'video') set.add(t)
  }
  return MEDIA_TYPE_ORDER.filter((t) => set.has(t))
}

function toggleMediaType(current: string | undefined, target: SingleMediaType | undefined): string | undefined {
  if (!target) return undefined
  const active = new Set(parseMediaTypes(current))
  if (active.has(target)) active.delete(target)
  else active.add(target)
  const next = MEDIA_TYPE_ORDER.filter((t) => active.has(t))
  if (next.length === 0 || next.length === MEDIA_TYPE_ORDER.length) return undefined
  return next.join(',')
}

function formatMediaTypes(value?: string): string {
  return parseMediaTypes(value)
    .map((t) => MEDIA_TYPE_LABELS[t])
    .join(' · ')
}

export default function App() {
  const [tab, setTab] = useState<NavTab>(() => {
    try {
      const raw = window.sessionStorage.getItem('dasfolio_nav_state_v1')
      if (raw) {
        const parsed = JSON.parse(raw) as { tab?: string }
        const valid: NavTab[] = [
          'dashboard', 'timeline', 'raw', 'people', 'places', 'directories',
          'explore', 'albums', 'shares', 'audit', 'settings',
        ]
        if (parsed.tab && valid.includes(parsed.tab as NavTab)) {
          return parsed.tab as NavTab
        }
      }
    } catch {
      // ignore storage errors
    }
    return 'dashboard'
  })
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [settings, setSettings] = useState<SettingsPayload | null>(null)
  const [diagModalReport, setDiagModalReport] = useState<SystemDiagnosticsReport | null>(null)
  const [diagHealing, setDiagHealing] = useState(false)
  const dismissedDiagKeyRef = useRef<string | null>(null)
  const autoHealingRef = useRef(false)
  const clientHealthFailCountRef = useRef(0)
  const sharedEventsRef = useRef<SharedEventSubscription | null>(null)
  const peopleSnapshot = useMemo<{ current?: PeopleSnapshot }>(() => ({}), [settings?.bootstrap?.db_path, settings?.catalog_epoch])
  const [storages, setStorages] = useState<StorageItem[]>([])
  const [indexerStatus, setIndexerStatus] = useState<IndexerStatus>(INITIAL_STATUS)
  const [mobileBackupActivity, setMobileBackupActivity] = useState<MobileBackupActivity | null>(null)
  const [aiStatus, setAiStatus] = useState<AIWorkerStatus>(INITIAL_AI_STATUS)
  const [aiReadiness, setAiReadiness] = useState<AIReadiness>(INITIAL_AI_READINESS)
  const [toast, setToast] = useState<string | null>(null)
  const [authRequired, setAuthRequired] = useState(false)
  const [authPassword, setAuthPassword] = useState('')
  const [authError, setAuthError] = useState<string | null>(null)
  const [authSubmitting, setAuthSubmitting] = useState(false)
  const [authSessionVersion, setAuthSessionVersion] = useState(0)
  const { confirmAction, dialog: confirmDialog } = useConfirmDialog()

  const [filter, setFilter] = useState<MediaFilter>(() => {
    try {
      const raw = window.sessionStorage.getItem('dasfolio_nav_state_v1')
      if (raw) {
        const parsed = JSON.parse(raw) as { filter?: MediaFilter }
        if (parsed.filter && typeof parsed.filter === 'object') {
          return { stack_pairs: true, ...parsed.filter }
        }
      }
    } catch {
      // ignore storage errors
    }
    return { stack_pairs: true }
  })

  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        'dasfolio_nav_state_v1',
        JSON.stringify({ tab, filter }),
      )
    } catch {
      // ignore storage errors
    }
  }, [tab, filter])
  const [searchInput, setSearchInput] = useState(() => filter.q || '')
  const [stackSimilar, setStackSimilar] = useState(true)
  const [stackState, setStackState] = useState<'idle' | 'pending' | 'ready'>('idle')
  const [semanticMode, setSemanticMode] = useState(false)
  const [items, setItems] = useState<MediaItem[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [nextCursor, setNextCursor] = useState<{ captured_at: string; id: number } | null>(null)
  const [loadingMedia, setLoadingMedia] = useState(false)

  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const lastSelectedIdxRef = useRef<number | null>(null)
  const [detailId, setDetailId] = useState<number | null>(null)
  const [detailNavIds, setDetailNavIds] = useState<number[] | null>(null)
  const [showAIInstallModal, setShowAIInstallModal] = useState(false)
  const [showAddStorageModal, setShowAddStorageModal] = useState(false)
  const [batchTagInput, setBatchTagInput] = useState('')

  const [rawSummary, setRawSummary] = useState<{
    summary: { total_raw: number; total_bytes: number; paired_count: number; raw_only_count: number }
    by_ext: Array<{ ext: string; count: number; total_bytes: number }>
  } | null>(null)
  const [directories, setDirectories] = useState<DirectoryEntry[]>([])
  const [dirSearch, setDirSearch] = useState('')
  const [facets, setFacets] = useState<{
    tags: Array<{ id: number; name: string; category: string; count: number }>
    places: Array<{ country: string; admin1: string | null; admin2?: string | null; count: number }>
    cameras: Array<{ camera_model: string; count: number }>
    lenses?: Array<{ lens_model: string; count: number }>
    years: Array<{ year: number; count: number }>
  } | null>(null)
  const [albums, setAlbums] = useState<Album[]>([])
  const [albumInnerView, setAlbumInnerView] = useState<'all' | 'folders'>('all')
  const [albumFolders, setAlbumFolders] = useState<DirectoryEntry[]>([])
  const [smartCategories, setSmartCategories] = useState<SmartCategory[]>([])
  const [timelineBuckets, setTimelineBuckets] = useState<
    Array<{ year: number; month: number | null; count: number }>
  >([])
  const [expandedSidebarYears, setExpandedSidebarYears] = useState<Record<number, boolean>>({})
  const [expandedExploreYear, setExpandedExploreYear] = useState<number | null>(null)
  const [showTagPicker, setShowTagPicker] = useState(false)
  const [tagPickerQuery, setTagPickerQuery] = useState('')
  const [tagPickerCat, setTagPickerCat] = useState<'all' | 'person' | 'scene' | 'place' | 'user' | 'folder'>('all')
  const [newAlbumName, setNewAlbumName] = useState('')
  const [albumSort, setAlbumSort] = useState<'updated' | 'captured' | 'name' | 'count'>(() => {
    try {
      const saved = window.localStorage.getItem('dasfolio_album_sort')
      if (saved === 'captured' || saved === 'name' || saved === 'count') return saved
    } catch {
      // ignore storage errors
    }
    return 'updated'
  })
  const changeAlbumSort = (mode: 'updated' | 'captured' | 'name' | 'count') => {
    setAlbumSort(mode)
    try {
      window.localStorage.setItem('dasfolio_album_sort', mode)
    } catch {
      // ignore storage errors
    }
  }
  const [showCreateAlbumModal, setShowCreateAlbumModal] = useState(false)
  const [modalAlbumName, setModalAlbumName] = useState('')
  const [modalAlbumDesc, setModalAlbumDesc] = useState('')
  const [creatingAlbum, setCreatingAlbum] = useState(false)
  const creatingAlbumRef = useRef(false)
  const [albumFormError, setAlbumFormError] = useState<string | null>(null)
  const [showSaveAlbumModal, setShowSaveAlbumModal] = useState(false)
  const [saveAlbumSource, setSaveAlbumSource] = useState<'filter' | 'selection'>('filter')
  const [saveAlbumMode, setSaveAlbumMode] = useState<'create' | 'append'>('create')
  const [saveAlbumName, setSaveAlbumName] = useState('')
  const [autoAdd, setAutoAdd] = useState(false)
  const [includeChildren, setIncludeChildren] = useState(true)
  const [albumFilter, setAlbumFilter] = useState<MediaFilter>({})
  const [linkedFolders, setLinkedFolders] = useState<{ storage_id: number; dir_path: string }[]>([])
  const [saveAlbumDesc, setSaveAlbumDesc] = useState('')
  const [saveAlbumSearch, setSaveAlbumSearch] = useState('')
  const [saveAlbumRegex, setSaveAlbumRegex] = useState(false)
  const albumsSortedByName = useMemo(
    () => [...albums].sort((a, b) => compareKoreanNames(a.name, b.name)),
    [albums],
  )
  const displayedAlbums = useMemo(() => {
    if (albumSort === 'name') return albumsSortedByName
    if (albumSort === 'count') {
      return [...albums].sort((a, b) => {
        if (b.item_count !== a.item_count) return b.item_count - a.item_count
        return compareKoreanNames(a.name, b.name)
      })
    }
    if (albumSort === 'captured') {
      return [...albums].sort((a, b) => {
        const ca = a.latest_captured_at || ''
        const cb = b.latest_captured_at || ''
        if (ca !== cb) return cb.localeCompare(ca)
        return compareKoreanNames(a.name, b.name)
      })
    }
    return [...albums].sort((a, b) => {
      const ua = a.updated_at || a.created_at || ''
      const ub = b.updated_at || b.created_at || ''
      if (ua !== ub) return ub.localeCompare(ua)
      return compareKoreanNames(a.name, b.name)
    })
  }, [albums, albumSort, albumsSortedByName])

  useEffect(() => {
    if (!showCreateAlbumModal && !showSaveAlbumModal) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowCreateAlbumModal(false)
        setShowSaveAlbumModal(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [showCreateAlbumModal, showSaveAlbumModal])
  const [saveTargetAlbumId, setSaveTargetAlbumId] = useState<string>('')
  const [savingToAlbum, setSavingToAlbum] = useState(false)
  const savingToAlbumRef = useRef(false)
  const [saveAlbumError, setSaveAlbumError] = useState<string | null>(null)
  const [folderSelectionClearKey, setFolderSelectionClearKey] = useState(0)
  const [folderPicked, setFolderPicked] = useState<PickedFolderMap>({})
  const [folderCollapsedKeys, setFolderCollapsedKeys] = useState<Set<string>>(new Set())
  const [quickTargetAlbumId, setQuickTargetAlbumId] = useState<string>('')
  const [quickAppendingFolders, setQuickAppendingFolders] = useState(false)
  const quickAppendingFoldersRef = useRef(false)
  const folderScrollTopRef = useRef<number>(0)
  const restoreFolderScrollRef = useRef<boolean>(false)
  const albumScrollTopRef = useRef<number>(0)
  const restoreAlbumScrollRef = useRef<boolean>(false)
  const [renamingAlbumId, setRenamingAlbumId] = useState<number | null>(null)
  const [renamingAlbumName, setRenamingAlbumName] = useState('')
  const [savingAlbumRename, setSavingAlbumRename] = useState(false)
  const savingAlbumRenameRef = useRef(false)
  const [lastAppendAlbumId, setLastAppendAlbumId] = useState<string>('')
  const [showAlbumRulesPanel, setShowAlbumRulesPanel] = useState(false)
  const [publicShareTarget, setPublicShareTarget] = useState<{
    albumId?: number
    mediaIds?: number[]
    sourceLabel: string
  } | null>(null)
  const [editingAlbumRule, setEditingAlbumRule] = useState<{
    albumId: number
    albumName: string
    ruleId: number
    filter: MediaFilter
    recursive: boolean
  } | null>(null)
  const [savingAlbumRule, setSavingAlbumRule] = useState(false)
  const [editRuleError, setEditRuleError] = useState<string | null>(null)
  const [showSmartFilterModal, setShowSmartFilterModal] = useState(false)
  const [smartFilterName, setSmartFilterName] = useState('')
  const [savingSmartFilter, setSavingSmartFilter] = useState(false)
  const [smartFilterError, setSmartFilterError] = useState<string | null>(null)
  const [activePersonName, setActivePersonName] = useState<string | null>(null)

  const navSessionTokenRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  )
  const isMacPlatform = useMemo(
    () =>
      typeof navigator !== 'undefined' &&
      /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent),
    [],
  )
  const [navHistory, setNavHistory] = useState<NavHistoryState>(() =>
    createNavHistory({
      tab,
      filter,
      albumInnerView,
      semanticMode,
      activePersonName,
    }),
  )
  const navHistoryRef = useRef<NavHistoryState>(navHistory)
  navHistoryRef.current = navHistory
  const projectedHistoryEntryIdRef = useRef<number>(navHistory.entries[navHistory.index].entryId)
  const isRestoringHistoryRef = useRef(false)
  const expectedPopstateRef = useRef<Array<{ entryId: number; at: number }>>([])
  const pendingBrowserPushRef = useRef<{
    payload: BrowserNavHistoryPayload
    timer: number
  } | null>(null)
  const preNavScrollYRef = useRef<{ y: number; at: number } | null>(null)
  const lastScrollYRef = useRef<number>(0)
  const pendingHistoryScrollRef = useRef<number | null>(null)
  const pendingAsyncScrollRef = useRef<{ top: number; seenLoading: boolean; at: number } | null>(null)
  const prevAuthRequiredRef = useRef<boolean>(authRequired)
  const aiReadinessRef = useRef<AIReadiness>(aiReadiness)
  aiReadinessRef.current = aiReadiness
  const modalOpenStateRef = useRef<boolean>(false)
  modalOpenStateRef.current =
    detailId != null ||
    showAddStorageModal ||
    showAIInstallModal ||
    showSaveAlbumModal ||
    showCreateAlbumModal ||
    showSmartFilterModal ||
    editingAlbumRule != null ||
    diagModalReport != null ||
    publicShareTarget != null

  const flushPendingBrowserPush = useCallback(() => {
    const pending = pendingBrowserPushRef.current
    if (!pending) return
    pendingBrowserPushRef.current = null
    window.clearTimeout(pending.timer)
    try {
      window.history.pushState(pending.payload, '', window.location.href)
      projectedHistoryEntryIdRef.current = pending.payload.entryId
    } catch {
      // ignore restricted history environments
    }
  }, [])

  const applyRestoredNavEntry = useCallback((target: NavHistoryEntry) => {
    isRestoringHistoryRef.current = true
    pendingHistoryScrollRef.current = target.scrollTop
    pendingAsyncScrollRef.current =
      (target.tab === 'timeline' || target.tab === 'raw') && target.scrollTop > 0
        ? { top: target.scrollTop, seenLoading: false, at: Date.now() }
        : null
    setDetailId(null)
    setDetailNavIds(null)
    setShowTagPicker(false)
    setPublicShareTarget(null)
    setRenamingAlbumId(null)
    setShowAlbumRulesPanel(false)
    setShowSaveAlbumModal(false)
    setShowCreateAlbumModal(false)
    setShowSmartFilterModal(false)
    setShowAddStorageModal(false)
    setShowAIInstallModal(false)
    setEditingAlbumRule(null)
    setSelectedIds(new Set())
    setTab(target.tab)
    setFilter({ ...target.filter })
    setAlbumInnerView(target.albumInnerView)
    setSemanticMode(target.semanticMode && aiReadinessRef.current.scene.ready)
    setActivePersonName(target.activePersonName)
    setSearchInput(target.filter.q || '')
  }, [])

  const navigateHistory = useCallback(
    (delta: -1 | 1): boolean => {
      if (authRequired) return false
      const curScroll = typeof window !== 'undefined' ? window.scrollY || 0 : 0
      const prevState = navHistoryRef.current
      const prevEntry = prevState.entries[prevState.index]
      const { state: nextState, target } = stepNavHistory(prevState, delta, curScroll)
      if (!target) return false
      if (pendingBrowserPushRef.current) {
        flushPendingBrowserPush()
      }
      navHistoryRef.current = nextState
      setNavHistory(nextState)
      applyRestoredNavEntry(target)
      try {
        if (projectedHistoryEntryIdRef.current === prevEntry.entryId) {
          projectedHistoryEntryIdRef.current = target.entryId
          expectedPopstateRef.current.push({ entryId: target.entryId, at: Date.now() })
          if (expectedPopstateRef.current.length > 20) {
            expectedPopstateRef.current = expectedPopstateRef.current.slice(-20)
          }
          if (delta === -1) window.history.back()
          else window.history.forward()
        }
      } catch {
        // ignore restricted history environments
      }
      return true
    },
    [authRequired, applyRestoredNavEntry, flushPendingBrowserPush],
  )

  useEffect(() => {
    try {
      const initialEntry = navHistoryRef.current.entries[navHistoryRef.current.index]
      const payload: BrowserNavHistoryPayload = {
        __dasfolioNav: true,
        sessionToken: navSessionTokenRef.current,
        entryId: initialEntry.entryId,
      }
      window.history.replaceState(payload, '', window.location.href)
      projectedHistoryEntryIdRef.current = initialEntry.entryId
    } catch {
      // ignore restricted history environments
    }
    return () => {
      if (pendingBrowserPushRef.current) {
        window.clearTimeout(pendingBrowserPushRef.current.timer)
        pendingBrowserPushRef.current = null
      }
    }
  }, [])

  // Reconcile browser history if user navigated via browser buttons while behind login gate
  useEffect(() => {
    const wasLocked = prevAuthRequiredRef.current
    prevAuthRequiredRef.current = authRequired
    if (!wasLocked || authRequired) return
    try {
      const st = window.history.state
      if (isBrowserNavPayload(st, navSessionTokenRef.current)) {
        projectedHistoryEntryIdRef.current = st.entryId
        const { state: nextState, target, changed } = jumpNavHistoryByEntryId(
          navHistoryRef.current,
          st.entryId,
          window.scrollY || 0,
        )
        if (changed && target) {
          navHistoryRef.current = nextState
          setNavHistory(nextState)
          applyRestoredNavEntry(target)
          return
        }
      }
      const cur = navHistoryRef.current.entries[navHistoryRef.current.index]
      const payload: BrowserNavHistoryPayload = {
        __dasfolioNav: true,
        sessionToken: navSessionTokenRef.current,
        entryId: cur.entryId,
      }
      window.history.replaceState(payload, '', window.location.href)
      projectedHistoryEntryIdRef.current = cur.entryId
    } catch {
      // ignore
    }
  }, [authRequired, applyRestoredNavEntry])

  useEffect(() => {
    const onScroll = () => {
      lastScrollYRef.current = window.scrollY || 0
    }
    const onUserManualScroll = () => {
      pendingAsyncScrollRef.current = null
      preNavScrollYRef.current = null
    }
    const onPrePointer = () => {
      pendingAsyncScrollRef.current = null
      preNavScrollYRef.current = { y: window.scrollY || 0, at: Date.now() }
    }
    const onPreKey = (e: KeyboardEvent) => {
      if (
        e.key === 'PageDown' ||
        e.key === 'PageUp' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === ' '
      ) {
        pendingAsyncScrollRef.current = null
      }
      preNavScrollYRef.current = { y: window.scrollY || 0, at: Date.now() }
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('wheel', onUserManualScroll, { passive: true })
    window.addEventListener('touchmove', onUserManualScroll, { passive: true })
    window.addEventListener('pointerdown', onPrePointer, { capture: true, passive: true })
    window.addEventListener('keydown', onPreKey, { capture: true, passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('wheel', onUserManualScroll)
      window.removeEventListener('touchmove', onUserManualScroll)
      window.removeEventListener('pointerdown', onPrePointer, { capture: true })
      window.removeEventListener('keydown', onPreKey, { capture: true })
    }
  }, [])

  useEffect(() => {
    if (isRestoringHistoryRef.current) {
      isRestoringHistoryRef.current = false
      preNavScrollYRef.current = null
      const targetTop = pendingHistoryScrollRef.current
      pendingHistoryScrollRef.current = null
      if (targetTop != null) {
        window.requestAnimationFrame(() => {
          if (typeof window.scrollTo === 'function') {
            window.scrollTo({ top: targetTop })
          }
        })
      }
      return
    }
    const pre = preNavScrollYRef.current
    const savedScroll = pre && Date.now() - pre.at < 1000 ? pre.y : lastScrollYRef.current
    preNavScrollYRef.current = null
    const { state: nextState, kind, activeEntry } = recordNavHistory(
      navHistoryRef.current,
      {
        tab,
        filter,
        albumInnerView,
        semanticMode,
        activePersonName,
      },
      savedScroll,
    )
    if (kind === 'noop') return
    pendingAsyncScrollRef.current = null
    navHistoryRef.current = nextState
    setNavHistory(nextState)
    if (kind === 'push') {
      const payload: BrowserNavHistoryPayload = {
        __dasfolioNav: true,
        sessionToken: navSessionTokenRef.current,
        entryId: activeEntry.entryId,
      }
      const now = Date.now()
      expectedPopstateRef.current = expectedPopstateRef.current.filter((x) => now - x.at < 1500)
      if (expectedPopstateRef.current.length > 0) {
        if (pendingBrowserPushRef.current) {
          window.clearTimeout(pendingBrowserPushRef.current.timer)
        }
        const timer = window.setTimeout(() => {
          flushPendingBrowserPush()
        }, 150)
        pendingBrowserPushRef.current = { payload, timer }
      } else {
        try {
          window.history.pushState(payload, '', window.location.href)
          projectedHistoryEntryIdRef.current = activeEntry.entryId
        } catch {
          // ignore restricted history environments
        }
      }
      if (!restoreFolderScrollRef.current && !restoreAlbumScrollRef.current) {
        if (typeof window.scrollTo === 'function') {
          window.scrollTo({ top: 0 })
        }
      }
    }
  }, [tab, filter, albumInnerView, semanticMode, activePersonName, flushPendingBrowserPush])

  useEffect(() => {
    const pending = pendingAsyncScrollRef.current
    if (!pending) return
    if (Date.now() - pending.at > 3000) {
      pendingAsyncScrollRef.current = null
      return
    }
    if (loadingMedia) {
      pending.seenLoading = true
      return
    }
    if (!pending.seenLoading) return
    const targetTop = pending.top
    pendingAsyncScrollRef.current = null
    window.requestAnimationFrame(() => {
      if (typeof window.scrollTo === 'function') {
        window.scrollTo({ top: targetTop })
      }
    })
  }, [loadingMedia, items])

  useEffect(() => {
    const onPopState = (e: PopStateEvent) => {
      if (authRequired) return
      if (!isBrowserNavPayload(e.state, navSessionTokenRef.current)) return
      const entryId = e.state.entryId
      const now = Date.now()
      expectedPopstateRef.current = expectedPopstateRef.current.filter((x) => now - x.at < 1500)
      const expectedIdx = expectedPopstateRef.current.findIndex((x) => x.entryId === entryId)
      if (expectedIdx >= 0) {
        expectedPopstateRef.current.splice(0, expectedIdx + 1)
        if (expectedPopstateRef.current.length === 0) {
          if (pendingBrowserPushRef.current) {
            flushPendingBrowserPush()
          } else {
            projectedHistoryEntryIdRef.current = entryId
          }
        }
        return
      }
      expectedPopstateRef.current = []
      if (pendingBrowserPushRef.current) {
        window.clearTimeout(pendingBrowserPushRef.current.timer)
        pendingBrowserPushRef.current = null
      }
      projectedHistoryEntryIdRef.current = entryId
      const curScroll = typeof window !== 'undefined' ? window.scrollY || 0 : 0
      const { state: nextState, target, changed } = jumpNavHistoryByEntryId(
        navHistoryRef.current,
        entryId,
        curScroll,
      )
      if (!changed || !target) return
      navHistoryRef.current = nextState
      setNavHistory(nextState)
      applyRestoredNavEntry(target)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [authRequired, applyRestoredNavEntry, flushPendingBrowserPush])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (authRequired || isImeComposing(e)) return
      if (
        modalOpenStateRef.current ||
        document.querySelector('[role="dialog"], [data-detail-modal-open="true"]')
      ) {
        return
      }
      const target = e.target as HTMLElement | null
      const isEditable =
        !!target &&
        (Boolean(target.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) ||
          target.isContentEditable)
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (e.key === '[' || e.code === 'BracketLeft' || (!isEditable && e.key === 'ArrowLeft')) {
          if (navHistoryRef.current.index > 0) {
            e.preventDefault()
            navigateHistory(-1)
          }
          return
        }
        if (e.key === ']' || e.code === 'BracketRight' || (!isEditable && e.key === 'ArrowRight')) {
          if (navHistoryRef.current.index < navHistoryRef.current.entries.length - 1) {
            e.preventDefault()
            navigateHistory(1)
          }
          return
        }
      }
      if (!isMacPlatform && !isEditable && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft') {
          if (navHistoryRef.current.index > 0) {
            e.preventDefault()
            navigateHistory(-1)
          }
        } else if (e.key === 'ArrowRight') {
          if (navHistoryRef.current.index < navHistoryRef.current.entries.length - 1) {
            e.preventDefault()
            navigateHistory(1)
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [authRequired, isMacPlatform, navigateHistory])

  const canGoBack = navHistory.index > 0
  const canGoForward = navHistory.index < navHistory.entries.length - 1
  const navPeopleNameMap = new Map<number, string>()
  for (const p of peopleSnapshot.current?.people ?? []) {
    navPeopleNameMap.set(p.id, p.name)
  }
  const backShortcutHint = isMacPlatform ? '⌘← · ⌘[' : 'Alt+←'
  const fwdShortcutHint = isMacPlatform ? '⌘→ · ⌘]' : 'Alt+→'
  const prevNavLabel = canGoBack
    ? describeNavEntry(navHistory.entries[navHistory.index - 1], {
        albums,
        storages,
        peopleNames: navPeopleNameMap,
      })
    : null
  const nextNavLabel = canGoForward
    ? describeNavEntry(navHistory.entries[navHistory.index + 1], {
        albums,
        storages,
        peopleNames: navPeopleNameMap,
      })
    : null

  const [tileSize, setTileSize] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('dasfolio_tile_size'))
      if (Number.isFinite(saved) && saved >= 100 && saved <= 380) return saved
    } catch {
      // ignore storage errors
    }
    return 180
  })
  const [tileFit, setTileFit] = useState<'cover' | 'contain'>(() => {
    try {
      const saved = window.localStorage.getItem('dasfolio_tile_fit')
      if (saved === 'contain' || saved === 'cover') return saved
    } catch {
      // ignore
    }
    return 'cover'
  })
  const [albumTileSize, setAlbumTileSize] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('dasfolio_album_tile_size'))
      if (Number.isFinite(saved) && saved >= 140 && saved <= 340) return saved
    } catch {
      // ignore
    }
    return 210
  })

  useEffect(() => {
    try {
      window.localStorage.setItem('dasfolio_tile_size', String(tileSize))
    } catch {
      // ignore
    }
  }, [tileSize])

  useEffect(() => {
    try {
      window.localStorage.setItem('dasfolio_tile_fit', tileFit)
    } catch {
      // ignore
    }
  }, [tileFit])

  useEffect(() => {
    try {
      window.localStorage.setItem('dasfolio_album_tile_size', String(albumTileSize))
    } catch {
      // ignore
    }
  }, [albumTileSize])

  const notify = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur))
    }, 3500)
  }, [])

  const triggerAIInstall = useCallback(
    async (kind: 'both' | 'face' | 'scene' | 'geo' | 'pet' | 'all' = 'both') => {
      setShowAIInstallModal(true)
      try {
        const res = await api.installAIModels(kind)
        setAiReadiness(res.readiness)
        if (res.already_installed) {
          notify('AI 모델이 이미 설치되어 있습니다.')
        }
      } catch (e) {
        notify(e instanceof Error ? e.message : 'AI 모델 설치 실패')
      }
    },
    [notify],
  )

  const reidEvent = useRef(0)
  const backupEventRef = useRef(0)
  const metaInFlightRef = useRef(false)
  const metaPendingRef = useRef(false)

  const refreshAlbumsMeta = useCallback(async () => {
    try {
      const [albRes, smartRes] = await Promise.all([
        api.listAlbums(),
        api.listSmartCategories(),
      ])
      setAlbums(albRes.albums)
      setSmartCategories(smartRes.smart_categories)
    } catch {
      // ignore transient error
    }
  }, [])

  const refreshAIStatus = useCallback(async () => {
    const reidAtStart = reidEvent.current
    try {
      const aiRes = await api.getAIStatus()
      setAiStatus((prev) => (reidAtStart === reidEvent.current ? aiRes : { ...aiRes, reid: prev.reid }))
      if (aiRes.readiness) setAiReadiness(aiRes.readiness)
    } catch {
      // ignore transient error
    }
  }, [])

  const refreshLiveStatus = useCallback(async () => {
    const reidAtStart = reidEvent.current
    try {
      const [idxRes, aiRes, albRes] = await Promise.all([
        api.getIndexerStatus(),
        api.getAIStatus(),
        api.listAlbums(),
      ])
      setIndexerStatus(idxRes)
      setAiStatus((prev) => (reidAtStart === reidEvent.current ? aiRes : { ...aiRes, reid: prev.reid }))
      if (aiRes.readiness) setAiReadiness(aiRes.readiness)
      setAlbums(albRes.albums)
    } catch {
      // ignore transient error
    }
  }, [])

  const loadMetaState = useCallback(async () => {
    if (metaInFlightRef.current) {
      metaPendingRef.current = true
      return
    }
    metaInFlightRef.current = true
    const reidAtStart = reidEvent.current
    const backupAtStart = backupEventRef.current
    try {
      const [sPayload, stRes, idxRes, aiRes, albRes, smartRes, bucketRes, backupActRes] = await Promise.all([
        api.getSettings(),
        api.listStorages(),
        api.getIndexerStatus(),
        api.getAIStatus(),
        api.listAlbums(),
        api.listSmartCategories(),
        api.getTimelineBuckets().catch(() => ({ buckets: [] })),
        api.getMobileBackupActivity(50).catch(() => null),
      ])
      setSettings(sPayload)
      setStorages(stRes.storages)
      setIndexerStatus(idxRes)
      setAiStatus((prev) => reidAtStart === reidEvent.current ? aiRes : { ...aiRes, reid: prev.reid })
      if (aiRes.readiness) setAiReadiness(aiRes.readiness)
      setAlbums(albRes.albums)
      setSmartCategories(smartRes.smart_categories)
      setTimelineBuckets(bucketRes.buckets || [])
      if (backupActRes && backupAtStart === backupEventRef.current) {
        setMobileBackupActivity(backupActRes)
      }
    } catch {
      // ignore on boot
    } finally {
      metaInFlightRef.current = false
      if (metaPendingRef.current) {
        metaPendingRef.current = false
        void loadMetaState()
      }
    }
  }, [])

  useEffect(() => {
    const onAuthRequired = () => setAuthRequired(true)
    window.addEventListener('dasfolio:auth-required', onAuthRequired)
    api
      .getAuthStatus()
      .then((res) => {
        if (res.auth_mode === 'owner_token' && !res.authenticated) {
          setAuthRequired(true)
        }
      })
      .catch(() => {
        // ignore if auth status endpoint unavailable
      })
    return () => window.removeEventListener('dasfolio:auth-required', onAuthRequired)
  }, [])

  const handleOwnerLogin = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      if (!authPassword.trim()) {
        setAuthError('비밀번호를 입력해 주세요.')
        return
      }
      setAuthSubmitting(true)
      setAuthError(null)
      try {
        await api.loginOwner(authPassword.trim())
        setAuthPassword('')
        setAuthRequired(false)
        setAuthSessionVersion((v) => v + 1)
        await loadMetaState()
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : '로그인에 실패했습니다.')
      } finally {
        setAuthSubmitting(false)
      }
    },
    [authPassword, loadMetaState],
  )

  // Periodic self-diagnostic health monitor (prompts user before healing unless auto_self_heal is enabled)
  useEffect(() => {
    if (authRequired || !settings?.is_local_client) return
    if (typeof api.getHealth !== 'function' || typeof api.getSystemDiagnostics !== 'function') return
    let cancelled = false

    const pollDiagnostics = async () => {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      let timedOut = false
      const timeoutId = controller
        ? window.setTimeout(() => {
            timedOut = true
            controller.abort()
          }, 8000)
        : null
      try {
        const health = await api.getHealth(controller?.signal)
        if (timeoutId !== null) window.clearTimeout(timeoutId)
        clientHealthFailCountRef.current = 0
        if (cancelled) return
        // If a previous client-connection stall recovered on its own, dismiss that banner automatically
        setDiagModalReport((prev) =>
          prev?.issues.every((i) => i.code === 'client_connection_stalled') ? null : prev,
        )
        if (!health?.degraded || !health.issues_count) return
        const report = await api.getSystemDiagnostics()
        if (cancelled || !report?.issues?.length) return
        const healable = report.issues.filter((i) => i.heal_action && i.heal_action !== 'none')
        if (!healable.length) return
        const fp = healable
          .map((i) => `${i.code}:${i.target}`)
          .sort()
          .join('|')

        if (report.auto_self_heal) {
          if (autoHealingRef.current) return
          autoHealingRef.current = true
          try {
            const first = healable[0]
            const res = await api.runSystemSelfHeal('all')
            if (!cancelled) {
              notify(`자가진단 자동 복구 완료 (${first.feature} — ${first.target}): ${res.summary}`)
              void loadMetaState()
            }
          } finally {
            autoHealingRef.current = false
          }
          return
        }

        if (dismissedDiagKeyRef.current === fp) return
        setDiagModalReport({ ...report, issues: healable })
      } catch {
        if (timeoutId !== null) window.clearTimeout(timeoutId)
        if (cancelled) return
        clientHealthFailCountRef.current += 1
        // Require 2 consecutive failures/timeouts (8s each) to avoid false positives during heavy bursts
        if (clientHealthFailCountRef.current >= 2) {
          const fp = 'client_connection_stalled:127.0.0.1:8765'
          if (dismissedDiagKeyRef.current === fp) return
          const nowIso = new Date().toISOString()
          setDiagModalReport({
            status: 'critical',
            checked_at: nowIso,
            auto_self_heal: Boolean(settings?.runtime?.auto_self_heal),
            metrics: {
              pid: 0,
              instance_id: '',
              db_ok: false,
              db_latency_ms: 0,
              wal_bytes: 0,
              storage_quiesce_all: false,
              storage_quiesced_count: 0,
              active_storage_ops: 0,
              face_directory_alive: false,
              photo_stacks_alive: false,
              disk_free_bytes: 0,
              last_heal_at: null,
              last_heal_summary: null,
            },
            issues: [
              {
                code: 'client_connection_stalled',
                severity: 'critical',
                feature: '브라우저 ↔ 로컬 서버 연결',
                target: '127.0.0.1:8765',
                detail: timedOut
                  ? '로컬 서버 응답이 2회 연속(8초 이상) 지연되고 있습니다. 여러 Dasfolio 탭이 연결을 점유했거나 서버가 멈췄을 수 있습니다.'
                  : '로컬 서버와 2회 연속 통신할 수 없습니다. 연결을 초기화하거나 서버 상태를 복구할 수 있습니다.',
                heal_action: 'client_reconnect',
                requires_restart: false,
                count: clientHealthFailCountRef.current,
                detected_at: nowIso,
              },
            ],
          })
        }
      }
    }

    const firstTimer = window.setTimeout(() => void pollDiagnostics(), 2500)
    const interval = window.setInterval(() => void pollDiagnostics(), 15000)
    return () => {
      cancelled = true
      window.clearTimeout(firstTimer)
      window.clearInterval(interval)
    }
  }, [authRequired, settings?.is_local_client, settings?.runtime?.auto_self_heal, loadMetaState, notify])

  useEffect(() => {
    if (authRequired) return
    loadMetaState()
    let prevIndexerState: string | null = null
    let prevAiState: string | null = null
    let prevAiBusy: boolean | null = null

    const sub = subscribeSharedEvents('/api/events', {
      onReconnect: () => {
        void loadMetaState()
      },
      onMessage: (rawData) => {
        try {
          const parsed = JSON.parse(rawData)
          if (parsed.type === 'albums_updated') {
            void loadMetaState()
          } else if (parsed.type === 'server_shutdown') {
            notify('Dasfolio 서버가 안전하게 종료 중입니다.')
          } else if (parsed.type === 'indexer_status' && parsed.data) {
            const nextIdx = parsed.data as IndexerStatus
            setIndexerStatus(nextIdx)
            // Only refresh metadata when transitioning into 'completed', not on initial SSE snapshot
            if (prevIndexerState !== null && prevIndexerState !== 'completed' && nextIdx.state === 'completed') {
              loadMetaState()
            }
            prevIndexerState = nextIdx.state
          } else if (parsed.type === 'reid_status' && parsed.data) {
            reidEvent.current++
            setAiStatus((prev) => ({ ...prev, reid: parsed.data }))
            if (parsed.data.state === 'completed') void refreshAIStatus()
          } else if (parsed.type === 'ai_status' && parsed.data) {
            const nextAi = parsed.data as AIWorkerStatus
            setAiStatus((prev) => ({ ...prev, ...nextAi }))
            if (prevAiState !== null && prevAiState !== 'completed' && nextAi.state === 'completed') {
              loadMetaState()
            }
            prevAiState = nextAi.state
          } else if (parsed.type === 'ai_readiness' && parsed.data) {
            const nextReady = parsed.data as AIReadiness
            setAiReadiness(nextReady)
            if (!nextReady.scene.ready) setSemanticMode(false)
            if (prevAiBusy === true && !nextReady.any_busy && nextReady.any_ready) {
              loadMetaState()
            }
            prevAiBusy = Boolean(nextReady.any_busy)
          } else if (parsed.type === 'photo_stacks_ready') {
            setStackState('ready')
          } else if (parsed.type === 'mobile_backup_status' && parsed.data) {
            backupEventRef.current++
            setMobileBackupActivity(parsed.data as MobileBackupActivity)
          } else if (parsed.type === 'storage_status') {
            loadMetaState()
          } else if (parsed.type === 'das_connected_notice' && parsed.data?.message) {
            notify(parsed.data.message)
          }
        } catch {
          // ignore keepalive
        }
      },
    })
    sharedEventsRef.current = sub
    return () => {
      sub.close()
      if (sharedEventsRef.current === sub) sharedEventsRef.current = null
    }
  }, [loadMetaState, refreshAIStatus, notify, authRequired, authSessionVersion])

  const effectiveFilter = useMemo<MediaFilter>(() => {
    if (tab === 'raw') return { ...filter, media_type: 'raw', stack_pairs: false }
    return filter
  }, [tab, filter])

  const mediaReqSeqRef = useRef(0)
  const mediaAbortRef = useRef<AbortController | null>(null)
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null)
  const loadingMediaRef = useRef(false)
  const [scrubberBuckets, setScrubberBuckets] = useState<TimelineBucket[]>([])
  const [jumpTarget, setJumpTarget] = useState<{ year: number; month: number; label: string } | null>(null)
  const [visibleDateKey, setVisibleDateKey] = useState<string | null>(null)

  const loadMedia = useCallback(
    async (
      reset: boolean,
      cursorArg?: { captured_at: string; id: number } | null,
      clearBeforeLoad = false,
    ) => {
      if (!reset && loadingMediaRef.current) return
      const seq = ++mediaReqSeqRef.current
      if (reset) {
        mediaAbortRef.current?.abort()
        mediaAbortRef.current = new AbortController()
      }
      const signal = mediaAbortRef.current?.signal
      if (reset && clearBeforeLoad) {
        setItems([])
        setTotal(0)
        setHasMore(false)
        setNextCursor(null)
      }
      loadingMediaRef.current = true
      setLoadingMedia(true)
      try {
        if (semanticMode && effectiveFilter.q) {
          const res = await api.semanticSearch(effectiveFilter.q, 80, stackSimilar)
          if (seq !== mediaReqSeqRef.current) return
          setItems(res.items)
          setTotal(res.total)
          setHasMore(false)
          setStackState('idle')
          setNextCursor(null)
        } else {
          const res = await api.queryMedia(
            effectiveFilter,
            reset ? (cursorArg ?? null) : cursorArg,
            120,
            stackSimilar,
            signal,
          )
          if (seq !== mediaReqSeqRef.current) return
          setItems((prev) => {
            if (reset) return res.items
            const seen = new Set(prev.map((x) => x.id))
            return [...prev, ...res.items.filter((x) => !seen.has(x.id))]
          })
          setTotal(res.total)
          if (reset || res.stacks_pending) setStackState(res.stacks_pending ? 'pending' : 'idle')
          setHasMore(res.has_more)
          setNextCursor(res.next_cursor)
        }
      } catch (e) {
        if (seq !== mediaReqSeqRef.current) return
        if (e instanceof DOMException && e.name === 'AbortError') return
        notify(e instanceof Error ? e.message : '사진 목록을 불러올 수 없습니다.')
      } finally {
        if (seq === mediaReqSeqRef.current) {
          loadingMediaRef.current = false
          setLoadingMedia(false)
        }
      }
    },
    [effectiveFilter, semanticMode, stackSimilar, notify],
  )

  useEffect(() => {
    // Avoid moving a scrolled gallery or losing a selection while the user is working.
    if (stackState !== 'ready' || !stackSimilar || (tab !== 'timeline' && tab !== 'raw')) return
    if (detailId !== null || selectedIds.size || items.length > 120 || loadingMedia) return
    setStackState('idle')
    void loadMedia(true)
  }, [stackState, stackSimilar, tab, detailId, selectedIds.size, items.length, loadingMedia, loadMedia])

  // Infinite scroll: automatically preload next batch ~600px before reaching the bottom
  useEffect(() => {
    if ((tab !== 'timeline' && tab !== 'raw') || !hasMore || !nextCursor || loadingMedia) return
    const el = loadMoreSentinelRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting) && !loadingMediaRef.current) {
          loadMedia(false, nextCursor)
        }
      },
      { rootMargin: '600px 0px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [tab, hasMore, nextCursor, loadingMedia, loadMedia])

  useEffect(() => {
    if (tab === 'timeline' || tab === 'raw') {
      setSelectedIds(new Set())
      setJumpTarget(null)
      setVisibleDateKey(null)
      loadMedia(true, null, true)
      if (!(semanticMode && effectiveFilter.q)) {
        let cancelled = false
        api
          .getTimelineBuckets(effectiveFilter)
          .then((r) => {
            if (!cancelled) setScrubberBuckets(r.buckets)
          })
          .catch(() => {
            if (!cancelled) setScrubberBuckets([])
          })
        return () => {
          cancelled = true
        }
      } else {
        setScrubberBuckets([])
      }
    }
    if (tab === 'raw') api.getRawSummary().then(setRawSummary).catch(() => {})
    if (tab === 'directories') api.getDirectories().then((r) => setDirectories(r.directories)).catch(() => {})
    if (tab === 'explore') api.getFacets().then(setFacets).catch(() => {})
    if (tab === 'albums') {
      api.listAlbums().then((r) => setAlbums(r.albums)).catch(() => {})
      api.listSmartCategories().then((r) => setSmartCategories(r.smart_categories)).catch(() => {})
    }
  }, [tab, effectiveFilter, semanticMode, loadMedia])

  useEffect(() => {
    if ((tab !== 'timeline' && tab !== 'raw') || scrubberBuckets.length < 2) return
    let rafId = 0
    const onScroll = () => {
      if (rafId) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        const sections = document.querySelectorAll<HTMLElement>('[data-scrubber-date]')
        let best: string | null = null
        for (const el of sections) {
          const top = el.getBoundingClientRect().top
          if (top <= 160) {
            best = el.dataset.scrubberDate || null
          } else {
            if (!best) best = el.dataset.scrubberDate || null
            break
          }
        }
        if (best) setVisibleDateKey(best)
      })
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [tab, scrubberBuckets.length])

  const handleScrubberJump = useCallback(
    (stop: ScrubberStop, isFirstStop: boolean) => {
      setSelectedIds(new Set())
      if (isFirstStop) {
        setJumpTarget(null)
        setVisibleDateKey(null)
        void loadMedia(true, null)
      } else {
        const sort = effectiveFilter.sort === 'oldest' ? 'oldest' : 'newest'
        setJumpTarget({ year: stop.year, month: stop.month, label: stop.label })
        setVisibleDateKey(`${stop.year}-${String(stop.month).padStart(2, '0')}`)
        void loadMedia(true, buildJumpCursor(stop.year, stop.month, sort))
      }
      if (typeof window.scrollTo === 'function') {
        window.scrollTo({ top: 0 })
      }
    },
    [effectiveFilter.sort, loadMedia],
  )

  useEffect(() => {
    if (filter.album_id == null) {
      setAlbumFolders([])
      setAlbumInnerView('all')
      return
    }
    let cancelled = false
    api
      .getDirectories(undefined, filter.album_id)
      .then((r) => {
        if (!cancelled) setAlbumFolders(r.directories)
      })
      .catch(() => {
        if (!cancelled) setAlbumFolders([])
      })
    return () => {
      cancelled = true
    }
  }, [filter.album_id])

  useEffect(() => {
    const t = window.setTimeout(() => {
      setFilter((prev) => {
        const nextQ = searchInput.trim() || undefined
        if (prev.q === nextQ) return prev
        return { ...prev, q: nextQ }
      })
    }, 250)
    return () => window.clearTimeout(t)
  }, [searchInput])

  const prevStateRef = useRef<string>(indexerStatus.state)
  useEffect(() => {
    // If another tab/window started indexing or added storages while this tab had none, sync immediately
    if (indexerStatus.state === 'running' && storages.length === 0) {
      loadMetaState()
    }
    if (prevStateRef.current === 'running' && indexerStatus.state === 'completed') {
      if (tab === 'timeline' || tab === 'raw') loadMedia(true)
      if (tab === 'raw') api.getRawSummary().then(setRawSummary).catch(() => {})
      if (tab === 'directories') api.getDirectories().then((r) => setDirectories(r.directories)).catch(() => {})
      if (tab === 'explore') api.getFacets().then(setFacets).catch(() => {})
    }
    prevStateRef.current = indexerStatus.state
  }, [indexerStatus.state, storages.length, tab, loadMedia, loadMetaState])

  // Keep another open window/tab synced on focus/visibility regain with lightweight status/albums refresh
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshLiveStatus()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refreshLiveStatus])

  const groupedItems = useMemo(() => {
    const groups: Array<{ dateKey: string; items: Array<{ item: MediaItem; idx: number }> }> = []
    const map = new Map<string, Array<{ item: MediaItem; idx: number }>>()
    items.forEach((item, idx) => {
      const key = item.captured_at && item.date_source !== 'mtime' ? item.captured_at.slice(0, 10) : '촬영일 미상'
      if (!map.has(key)) {
        const arr: Array<{ item: MediaItem; idx: number }> = []
        map.set(key, arr)
        groups.push({ dateKey: key, items: arr })
      }
      map.get(key)!.push({ item, idx })
    })
    return groups
  }, [items])

  function toggleSelect(idx: number, id: number, e: React.MouseEvent) {
    e.stopPropagation()
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (e.shiftKey && lastSelectedIdxRef.current !== null) {
        const start = Math.min(lastSelectedIdxRef.current, idx)
        const end = Math.max(lastSelectedIdxRef.current, idx)
        for (let i = start; i <= end; i++) {
          if (items[i]) next.add(items[i].id)
        }
      } else {
        if (next.has(id)) next.delete(id)
        else next.add(id)
      }
      lastSelectedIdxRef.current = idx
      return next
    })
  }

  function selectDateGroup(groupItems: Array<{ item: MediaItem }>) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      const allSelected = groupItems.every((g) => next.has(g.item.id))
      for (const g of groupItems) {
        if (allSelected) next.delete(g.item.id)
        else next.add(g.item.id)
      }
      return next
    })
  }

  async function runBatch(payload: Omit<Parameters<typeof api.batchMedia>[0], 'media_ids'>) {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) return
    try {
      await api.batchMedia({ media_ids: ids, ...payload })
      notify(`${ids.length}개 항목에 일괄 적용했습니다.`)
      await loadMedia(true)
      loadMetaState()
    } catch (e) {
      notify(e instanceof Error ? e.message : '일괄 적용 실패')
    }
  }

  function describeFilterChips(
    f: MediaFilter,
  ): Array<{ label: string; className: string }> {
    const chips: Array<{ label: string; className: string }> = []
    if (f.year != null) {
      chips.push({
        label: f.month != null ? `${f.year}년 ${f.month}월` : `${f.year}년`,
        className: 'bg-[#FF9F0A]/15 text-[#FFB340]',
      })
    }
    if (f.place_country || f.place_admin1 || f.place_admin2) {
      const placeLabel = [f.place_country, f.place_admin1, f.place_admin2]
        .filter((v): v is string => Boolean(v && v.trim()))
        .filter((v, i, arr) => i === 0 || v !== arr[i - 1])
        .join(' · ')
      chips.push({ label: `장소: ${placeLabel}`, className: 'bg-[#30D158]/15 text-[#30D158]' })
    }
    if (f.gps_source) {
      const srcLabel =
        f.gps_source === 'ai_estimated'
          ? 'AI 추정 위치'
          : f.gps_source === 'inferred_folder'
            ? '폴더 추정 위치'
            : f.gps_source === 'inferred_time'
              ? '시간 보간 위치'
              : f.gps_source === 'none'
                ? 'GPS 없음'
                : 'EXIF GPS'
      chips.push({ label: srcLabel, className: 'bg-[#AF52DE]/18 text-[#DA8FFF]' })
    }
    if (f.min_lat != null && f.max_lat != null && f.min_lon != null && f.max_lon != null) {
      chips.push({ label: '지도 선택 영역', className: 'bg-[#FF453A]/15 text-[#FF6961]' })
    }
    if (f.media_type) {
      const mtLabel = formatMediaTypes(f.media_type)
      if (mtLabel) {
        chips.push({
          label: f.raw_ext ? `${mtLabel} (${f.raw_ext.replace('.', '').toUpperCase()})` : mtLabel,
          className: 'bg-[#32ADE6]/15 text-[#64D2FF]',
        })
      }
    }
    if (f.raw_pair_filter) {
      chips.push({
        label: f.raw_pair_filter === 'paired' ? 'RAW+JPG 쌍' : 'RAW 단독',
        className: 'bg-white/[0.08] text-[#E5E5EA]',
      })
    }
    if (f.camera_model) {
      chips.push({ label: `카메라: ${f.camera_model}`, className: 'bg-white/[0.08] text-[#E5E5EA]' })
    }
    if (f.lens_model) {
      chips.push({ label: `렌즈: ${f.lens_model}`, className: 'bg-[#BF5AF2]/15 text-[#DA8FFF]' })
    }
    if (f.storage_id != null) {
      const stName = storages.find((s) => s.id === f.storage_id)?.name || `스토리지 #${f.storage_id}`
      chips.push({
        label: f.dir_path ? `${stName}/${f.dir_path}` : stName,
        className: 'bg-[#0A84FF]/15 text-[#64B5FF]',
      })
    }
    if (f.album_id != null) {
      const albName = albums.find((a) => a.id === f.album_id)?.name || `앨범 #${f.album_id}`
      chips.push({ label: `앨범: ${albName}`, className: 'bg-[#FF375F]/15 text-[#FF6482]' })
    }
    if (f.person_id != null) {
      const pLabel =
        f.person_id === filter.person_id && activePersonName
          ? activePersonName
          : `인물 #${f.person_id}`
      chips.push({ label: `인물: ${pLabel}`, className: 'bg-[#BF5AF2]/18 text-[#DA8FFF]' })
    }
    if (f.favorite) {
      chips.push({ label: '즐겨찾기', className: 'bg-[#FF453A]/15 text-[#FF6961]' })
    }
    if (f.pick_flag === 'pick') {
      chips.push({ label: '선별 (Pick)', className: 'bg-[#30D158]/15 text-[#30D158]' })
    } else if (f.pick_flag === 'reject') {
      chips.push({ label: '제외 (Reject)', className: 'bg-[#FF453A]/15 text-[#FF6961]' })
    }
    if (f.min_rating && f.min_rating > 0) {
      chips.push({ label: `★${f.min_rating} 이상`, className: 'bg-[#FFD60A]/15 text-[#FFD60A]' })
    }
    if (f.q?.trim()) {
      chips.push({ label: `검색: "${f.q.trim()}"`, className: 'bg-white/[0.1] text-white' })
    }
    if (f.tag_ids && f.tag_ids.length > 0) {
      const names = f.tag_ids.map((id) => {
        const found = facets?.tags.find((t) => t.id === id)
        return found ? `#${found.name}` : `#${id}`
      })
      const modeLabel = f.tag_ids.length > 1 ? (f.tag_match === 'or' ? ' (OR)' : ' (AND)') : ''
      chips.push({
        label: `${names.slice(0, 3).join(f.tag_match === 'or' ? ' / ' : ' + ')}${names.length > 3 ? ` 외 ${names.length - 3}` : ''}${modeLabel}`,
        className: 'bg-[#30D158]/15 text-[#30D158]',
      })
    }
    return chips
  }

  function openSmartFilterModal() {
    setSmartFilterError(null)
    setSmartFilterName(suggestAlbumNameFromFilter())
    setShowSmartFilterModal(true)
  }

  async function handleConfirmSmartFilter() {
    const clean = smartFilterName.trim()
    if (!clean) {
      setSmartFilterError('스마트 카테고리 이름을 입력해 주세요.')
      return
    }
    setSavingSmartFilter(true)
    setSmartFilterError(null)
    try {
      await api.createSmartCategory(clean, effectiveFilter)
      setShowSmartFilterModal(false)
      setSmartFilterName('')
      notify(`스마트 카테고리 '${clean}'을(를) 저장했습니다.`)
      const scRes = await api.listSmartCategories()
      setSmartCategories(scRes.smart_categories)
      loadMetaState()
    } catch (e) {
      const msg = e instanceof Error ? e.message : '스마트 카테고리 저장 실패'
      setSmartFilterError(msg)
      notify(msg)
    } finally {
      setSavingSmartFilter(false)
    }
  }

  function suggestAlbumNameFromFilter(): string {
    const parts: string[] = []
    if (filter.year != null) {
      parts.push(filter.month != null ? `${filter.year}년 ${filter.month}월` : `${filter.year}년`)
    }
    if (activePersonName) parts.push(activePersonName)
    if (filter.place_admin2 || filter.place_admin1 || filter.place_country) {
      parts.push(filter.place_admin2 || filter.place_admin1 || filter.place_country || '')
    }
    if (filter.gps_source === 'ai_estimated') parts.push('AI 추정 위치')
    else if (filter.gps_source === 'inferred_folder') parts.push('폴더 추정 위치')
    else if (filter.gps_source === 'none') parts.push('GPS 없음')
    if (filter.camera_model) parts.push(filter.camera_model)
    if (filter.lens_model) parts.push(filter.lens_model)
    if (filter.media_type) {
      const mtLabel = formatMediaTypes(filter.media_type)
      if (mtLabel) parts.push(mtLabel)
    }
    if (filter.favorite) parts.push('즐겨찾기')
    if (filter.pick_flag === 'pick') parts.push('선별')
    if (filter.min_rating) parts.push(`★${filter.min_rating}+`)
    if (filter.q?.trim()) parts.push(filter.q.trim())
    return parts.filter(Boolean).slice(0, 3).join(' · ')
  }

  function openSaveToAlbumModal(source: 'filter' | 'selection' = 'filter',
    special?: { filter: MediaFilter; name: string; folders?: typeof linkedFolders }) {
    if (!special && source === 'filter' && semanticMode && effectiveFilter.q) {
      notify('AI 장면 검색 결과는 사진을 선택해 저장해 주세요. 자동 추가는 일반 검색을 지원합니다.')
      return
    }
    setAutoAdd(!!special)
    setIncludeChildren(true)
    setLinkedFolders(special?.folders ?? [])
    setAlbumFilter(special?.filter ?? effectiveFilter)
    setSaveAlbumSource(source)
    setSaveAlbumError(null)
    setSaveAlbumName(special?.name ?? suggestAlbumNameFromFilter())
    setSaveAlbumDesc('')
    setSaveAlbumSearch('')
    const rememberedAlbum = lastAppendAlbumId
      ? albums.find((a) => String(a.id) === lastAppendAlbumId)
      : undefined
    if (rememberedAlbum) {
      setSaveAlbumMode('append')
      setSaveTargetAlbumId(String(rememberedAlbum.id))
    } else {
      setSaveAlbumMode('create')
      setSaveTargetAlbumId(albums[0] ? String(albums[0].id) : '')
    }
    setShowSaveAlbumModal(true)
  }

  async function handleConfirmSaveToAlbum() {
    if (savingToAlbumRef.current) return
    if (saveAlbumMode === 'create' && !saveAlbumName.trim()) {
      setSaveAlbumError('새 앨범 이름을 입력해 주세요.')
      return
    }
    if (saveAlbumMode === 'append' && !saveTargetAlbumId) {
      setSaveAlbumError('추가할 기존 앨범을 선택해 주세요.')
      return
    }
    if (saveAlbumSource === 'selection' && selectedIds.size === 0) {
      setSaveAlbumError('선택한 사진이 없습니다.')
      return
    }
    savingToAlbumRef.current = true
    setSavingToAlbum(true)
    setSaveAlbumError(null)
    try {
      const isSelection = saveAlbumSource === 'selection'
      const hasFolderScope = !isSelection && (linkedFolders.length > 0 || albumFilter.dir_path != null)
      const res = await api.saveToAlbumFromFilter({
        mode: saveAlbumMode,
        album_id: saveAlbumMode === 'append' ? Number(saveTargetAlbumId) : null,
        name: saveAlbumMode === 'create' ? saveAlbumName.trim() : null,
        description: saveAlbumMode === 'create' ? saveAlbumDesc.trim() : '',
        filter: isSelection ? undefined : albumFilter,
        auto_add: isSelection ? false : autoAdd,
        recursive: hasFolderScope ? includeChildren : false,
        folders: isSelection ? [] : linkedFolders,
        media_ids: isSelection ? Array.from(selectedIds) : null,
      })
      setShowSaveAlbumModal(false)
      setSaveAlbumName('')
      setSaveAlbumDesc('')
      if (saveAlbumMode === 'append' || linkedFolders.length > 0) {
        setLastAppendAlbumId(String(res.album_id))
        setQuickTargetAlbumId(String(res.album_id))
      }
      if (linkedFolders.length > 0) {
        setFolderPicked({})
        setFolderSelectionClearKey((k) => k + 1)
      }
      if (saveAlbumSource === 'selection') setSelectedIds(new Set())
      notify(
        autoAdd
          ? `'${res.album_name}' 자동 추가 조건 누적 완료 (총 조건 ${res.total_rules ?? 1}개 · 새 사진 +${res.added_count.toLocaleString()}장 / 총 ${res.total_in_album.toLocaleString()}장)`
          : saveAlbumMode === 'create'
            ? `'${res.album_name}' 앨범을 만들고 ${res.total_in_album.toLocaleString()}장을 저장했습니다.`
            : `'${res.album_name}' 앨범에 ${res.added_count.toLocaleString()}장을 누적 추가했습니다. (총 ${res.total_in_album.toLocaleString()}장)`,
      )
      await refreshAlbumsMeta()
    } catch (e) {
      const msg = e instanceof Error ? e.message : '앨범 저장 실패'
      setSaveAlbumError(msg)
      notify(msg)
    } finally {
      savingToAlbumRef.current = false
      setSavingToAlbum(false)
    }
  }

  async function handleQuickAppendFolders(
    albumId: number,
    folders: { storage_id: number; dir_path: string }[],
    clearSelection = false,
  ) {
    if (!folders.length || quickAppendingFoldersRef.current) return
    quickAppendingFoldersRef.current = true
    setQuickAppendingFolders(true)
    try {
      const res = await api.saveToAlbumFromFilter({
        mode: 'append',
        album_id: albumId,
        auto_add: true,
        recursive: true,
        folders,
        filter: { stack_pairs: false },
      })
      setLastAppendAlbumId(String(res.album_id))
      setQuickTargetAlbumId(String(res.album_id))
      if (clearSelection) {
        setFolderPicked({})
        setFolderSelectionClearKey((k) => k + 1)
      }
      notify(
        `'${res.album_name}'에 누적 추가 완료 (+${res.added_count.toLocaleString()}장 / 총 ${res.total_in_album.toLocaleString()}장 · 누적 조건 ${res.total_rules ?? 1}개)`,
      )
      await refreshAlbumsMeta()
    } catch (e) {
      notify(e instanceof Error ? e.message : '앨범 누적 추가 실패')
    } finally {
      quickAppendingFoldersRef.current = false
      setQuickAppendingFolders(false)
    }
  }

  async function handleSaveEditedAlbumRule() {
    if (!editingAlbumRule) return
    setSavingAlbumRule(true)
    setEditRuleError(null)
    try {
      const res = await api.updateAlbumRule(editingAlbumRule.albumId, editingAlbumRule.ruleId, {
        filter: editingAlbumRule.filter,
        recursive: editingAlbumRule.recursive,
      })
      setEditingAlbumRule(null)
      notify(
        res.merged_duplicate
          ? `'${editingAlbumRule.albumName}' 중복 조건을 정리했습니다. (총 ${res.total_in_album.toLocaleString()}장)`
          : `'${editingAlbumRule.albumName}' 연동 조건을 수정했습니다. (+${res.added_count.toLocaleString()}장 / 총 ${res.total_in_album.toLocaleString()}장)`,
      )
      if (tab === 'timeline' && filter.album_id === editingAlbumRule.albumId) {
        void loadMedia(true)
      }
      await refreshAlbumsMeta()
    } catch (e) {
      const msg = e instanceof Error ? e.message : '연동 조건 수정 실패'
      setEditRuleError(msg)
      notify(msg)
    } finally {
      setSavingAlbumRule(false)
    }
  }

  async function handleCreateAlbum(albumName: string, description = '') {
    if (creatingAlbumRef.current) return false
    const clean = albumName.trim()
    if (!clean) {
      setAlbumFormError('앨범 이름을 입력해 주세요.')
      return false
    }
    creatingAlbumRef.current = true
    setCreatingAlbum(true)
    setAlbumFormError(null)
    try {
      const created = await api.createAlbum(clean, description.trim())
      const res = await api.listAlbums()
      setAlbums(res.albums)
      if (tab === 'directories' && created?.id != null) {
        setQuickTargetAlbumId(String(created.id))
        setLastAppendAlbumId(String(created.id))
      }
      setNewAlbumName('')
      setModalAlbumName('')
      setModalAlbumDesc('')
      setShowCreateAlbumModal(false)
      notify(`'${clean}' 앨범을 생성했습니다.`)
      return true
    } catch (e) {
      const msg = e instanceof Error ? e.message : '앨범 생성에 실패했습니다.'
      setAlbumFormError(msg)
      notify(msg)
      return false
    } finally {
      creatingAlbumRef.current = false
      setCreatingAlbum(false)
    }
  }

  async function handleSaveAlbumRename(albumId: number) {
    if (savingAlbumRenameRef.current) return
    const clean = renamingAlbumName.trim()
    if (!clean) {
      notify('앨범 이름을 입력해 주세요.')
      return
    }
    savingAlbumRenameRef.current = true
    setSavingAlbumRename(true)
    try {
      await api.updateAlbum(albumId, { name: clean })
      const res = await api.listAlbums()
      setAlbums(res.albums)
      setRenamingAlbumId(null)
      setRenamingAlbumName('')
      notify(`앨범 이름을 '${clean}'(으)로 변경했습니다.`)
    } catch (e) {
      notify(e instanceof Error ? e.message : '앨범 이름 변경에 실패했습니다.')
    } finally {
      savingAlbumRenameRef.current = false
      setSavingAlbumRename(false)
    }
  }

  async function handleSetAlbumCover(albumId: number, mediaId: number | null) {
    try {
      await api.updateAlbum(
        albumId,
        mediaId == null ? { clear_cover: true } : { cover_media_id: mediaId },
      )
      if (mediaId != null) {
        setItems((prev) =>
          prev.map((m) => (m.id === mediaId ? { ...m, exclude_from_cover: 0 } : m)),
        )
      }
      const res = await api.listAlbums()
      setAlbums(res.albums)
      const albName = res.albums.find((a) => a.id === albumId)?.name || '앨범'
      notify(
        mediaId == null
          ? `'${albName}' 대표 사진 지정을 해제했습니다. (자동 베스트샷 선택)`
          : `'${albName}' 대표 사진(베스트샷)으로 지정했습니다.`,
      )
    } catch (e) {
      notify(e instanceof Error ? e.message : '앨범 대표 사진 지정에 실패했습니다.')
    }
  }

  async function handleToggleExcludeFromCover(mediaId: number, currentlyExcluded: boolean) {
    try {
      const next = !currentlyExcluded
      await api.patchMedia(mediaId, { exclude_from_cover: next })
      setItems((prev) =>
        prev.map((m) => (m.id === mediaId ? { ...m, exclude_from_cover: next ? 1 : 0 } : m)),
      )
      const res = await api.listAlbums()
      setAlbums(res.albums)
      notify(
        next
          ? '이 사진을 대시보드·앨범 대표사진 후보에서 제외했습니다.'
          : '이 사진의 대표사진 제외 설정을 해제했습니다.',
      )
    } catch (e) {
      notify(e instanceof Error ? e.message : '대표사진 제외 설정 변경에 실패했습니다.')
    }
  }

  useEffect(() => {
    if (tab === 'directories' && restoreFolderScrollRef.current) {
      restoreFolderScrollRef.current = false
      const targetTop = folderScrollTopRef.current
      window.requestAnimationFrame(() => {
        if (typeof window.scrollTo === 'function') {
          window.scrollTo({ top: targetTop })
        }
      })
    } else if (tab === 'albums' && restoreAlbumScrollRef.current) {
      restoreAlbumScrollRef.current = false
      const targetTop = albumScrollTopRef.current
      window.requestAnimationFrame(() => {
        if (typeof window.scrollTo === 'function') {
          window.scrollTo({ top: targetTop })
        }
      })
    }
  }, [tab])

  async function openCurrentFolderInFinder(storageId: number, dirPath: string) {
    try {
      await api.revealInFinder({ storage_id: storageId, dir_path: dirPath, mode: 'open_dir' })
      notify('Finder에서 폴더를 열었습니다.')
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Finder 열기 실패')
    }
  }

  function navigateDetail(dir: -1 | 1, anchor?: number) {
    if (detailId == null) return
    const navList = detailNavIds ?? items.map((x) => x.id)
    const current = navList.indexOf(detailId)
    const idx = current < 0 && anchor != null ? navList.indexOf(anchor) : current
    if (idx === -1) return
    const target = navList[idx + dir]
    if (target != null) setDetailId(target)
  }

  const yearTree = useMemo(() => {
    const byYear = new Map<number, { year: number; total: number; months: Array<{ month: number; count: number }> }>()
    for (const b of timelineBuckets) {
      if (b.year == null) continue
      let entry = byYear.get(b.year)
      if (!entry) {
        entry = { year: b.year, total: 0, months: [] }
        byYear.set(b.year, entry)
      }
      entry.total += b.count
      if (b.month != null && b.month >= 1 && b.month <= 12) {
        entry.months.push({ month: b.month, count: b.count })
      }
    }
    const list = Array.from(byYear.values()).sort((a, b) => b.year - a.year)
    for (const y of list) {
      y.months.sort((a, b) => b.month - a.month)
    }
    return list
  }, [timelineBuckets])

  const isLocalClient = settings?.is_local_client ?? true
  const hasActiveFilters = Boolean(
    filter.q ||
      filter.storage_id != null ||
      filter.dir_path != null ||
      filter.media_type ||
      filter.raw_ext ||
      filter.raw_pair_filter ||
      filter.tag_ids?.length ||
      filter.album_id != null ||
      filter.person_id != null ||
      filter.place_country ||
      filter.place_admin1 ||
      filter.place_admin2 ||
      filter.gps_source ||
      filter.min_lat != null ||
      filter.year != null ||
      filter.month != null ||
      filter.camera_model ||
      filter.lens_model ||
      filter.favorite ||
      filter.min_rating ||
      filter.pick_flag,
  )

  const toggleNavGroup = (groupKey: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }))
  }

  const navGroups: Array<{
    key: string
    title: string
    items: Array<{
      key: NavTab
      label: string
      icon: typeof ImageIcon
      iconColor: string
      badge?: number
    }>
  }> = [
    {
      key: 'overview',
      title: '개요',
      items: [{ key: 'dashboard', label: '대시보드', icon: LayoutDashboard, iconColor: 'text-[#0A84FF]' }],
    },
    {
      key: 'library',
      title: '라이브러리',
      items: [
        { key: 'timeline', label: '모든 사진', icon: ImageIcon, iconColor: 'text-[#32ADE6]' },
        { key: 'raw', label: 'RAW 보관함', icon: Camera, iconColor: 'text-[#FF9F0A]' },
        { key: 'directories', label: '폴더', icon: FolderTree, iconColor: 'text-[#5AC8FA]' },
      ],
    },
    {
      key: 'discover',
      title: '분류 · AI',
      items: [
        {
          key: 'people',
          label: '인물 · AI',
          icon: Users,
          iconColor: 'text-[#BF5AF2]',
          badge: aiStatus.needs_review_count,
        },
        { key: 'places', label: '장소 · 지도', icon: MapPin, iconColor: 'text-[#FF453A]' },
        { key: 'explore', label: '태그 · 장비', icon: Compass, iconColor: 'text-[#30D158]' },
        { key: 'albums', label: '앨범', icon: Layers, iconColor: 'text-[#FF375F]' },
      ],
    },
    {
      key: 'system',
      title: '관리 · 시스템',
      items: [
        {
          key: 'shares',
          label: '외부 공유',
          icon: Link2,
          iconColor: 'text-[#64D2FF]',
        },
        {
          key: 'audit',
          label: '인덱싱 검사',
          icon: ShieldCheck,
          iconColor: 'text-[#64D2FF]',
          badge: indexerStatus.total_failed_items,
        },
        { key: 'settings', label: '설정', icon: Settings, iconColor: 'text-[#AEAEB2]' },
      ],
    },
  ]

  return (
    <div className="min-h-screen flex bg-[#111113] text-[#F5F5F7] pb-10">
      {/* macOS Translucent Sidebar */}
      <aside className="w-[232px] shrink-0 border-r border-white/[0.07] bg-[#161619] flex flex-col justify-between sticky top-0 h-[calc(100vh-2.5rem)]">
        <div className="px-3 py-4 space-y-4 overflow-y-auto">
          {/* Minimal macOS Wordmark with Back/Forward Navigation */}
          <div className="px-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <img src="/icon.png" alt="Dasfolio" className="w-6 h-6 rounded-[6px] shrink-0" />
              <span className="font-semibold text-[15px] tracking-[-0.02em] text-[#F5F5F7] truncate">
                Dasfolio
              </span>
            </div>
            <div
              className="inline-flex items-center rounded-lg bg-white/[0.05] border border-white/[0.08] p-0.5 shrink-0"
              role="group"
              aria-label="화면 이동 기록"
            >
              <button
                type="button"
                disabled={!canGoBack || authRequired}
                onClick={() => navigateHistory(-1)}
                aria-label="뒤로 가기"
                aria-description={prevNavLabel ? `뒤로: ${prevNavLabel}` : undefined}
                title={
                  prevNavLabel
                    ? `뒤로: ${prevNavLabel} (${backShortcutHint})`
                    : `뒤로 가기 (${backShortcutHint})`
                }
                className="p-1 rounded-md text-[#D1D1D6] hover:bg-white/[0.1] hover:text-white disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed transition"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!canGoForward || authRequired}
                onClick={() => navigateHistory(1)}
                aria-label="앞으로 가기"
                aria-description={nextNavLabel ? `앞으로: ${nextNavLabel}` : undefined}
                title={
                  nextNavLabel
                    ? `앞으로: ${nextNavLabel} (${fwdShortcutHint})`
                    : `앞으로 가기 (${fwdShortcutHint})`
                }
                className="p-1 rounded-md text-[#D1D1D6] hover:bg-white/[0.1] hover:text-white disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed transition"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Categorized Navigation */}
          <nav className="space-y-4 text-[13px]">
            {navGroups.slice(0, 3).map((group) => {
              const collapsed = !!collapsedGroups[group.key]
              return (
                <div key={group.key} className="space-y-0.5">
                  <button
                    onClick={() => toggleNavGroup(group.key)}
                    className="w-full px-2.5 py-1 flex items-center justify-between text-[11px] font-semibold text-[#636366] hover:text-[#98989D] transition"
                  >
                    <span>{group.title}</span>
                    {collapsed ? (
                      <ChevronRight className="w-3 h-3" />
                    ) : (
                      <ChevronDown className="w-3 h-3" />
                    )}
                  </button>
                  {!collapsed && (
                    <div className="space-y-0.5">
                      {group.items.map(({ key, label, icon: Icon, iconColor, badge }) => {
                        const active = tab === key
                        const isPeopleDisabled =
                          key === 'people' && (!aiReadiness.any_ready || aiReadiness.any_busy)
                        return (
                          <div key={key} className="space-y-1">
                            <button
                              disabled={isPeopleDisabled}
                              title={
                                isPeopleDisabled
                                  ? aiReadiness.any_busy
                                    ? 'AI 모델 설치/업데이트 중에는 일시 비활성화됩니다.'
                                    : 'AI 모델이 설치되어 있지 않습니다. 아래 AI 모델 설치 버튼을 눌러 주세요.'
                                  : undefined
                              }
                              onClick={() => {
                                if (key === 'timeline' || key === 'raw') {
                                  setSearchInput('')
                                  setSemanticMode(false)
                                  setFilter({ stack_pairs: true })
                                }
                                setTab(key)
                              }}
                              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[7px] transition ${
                                isPeopleDisabled
                                  ? 'opacity-40 cursor-not-allowed text-[#636366]'
                                  : active
                                    ? 'bg-white/[0.11] text-white font-medium'
                                    : 'text-[#D1D1D6] hover:bg-white/[0.05]'
                              }`}
                            >
                              <span className="flex items-center gap-2.5 min-w-0">
                                <Icon
                                  className={`w-4 h-4 shrink-0 stroke-[1.8] ${
                                    isPeopleDisabled ? 'text-[#636366]' : iconColor
                                  }`}
                                />
                                <span className="truncate">{label}</span>
                              </span>
                              {key === 'people' && aiReadiness.any_busy ? (
                                <span className="text-[10px] text-[#98989D] inline-flex items-center gap-1">
                                  <Loader2 className="w-2.5 h-2.5 animate-spin text-[#0A84FF]" />
                                  {aiReadiness.face.op_state === 'updating' ||
                                  aiReadiness.scene.op_state === 'updating'
                                    ? '업데이트'
                                    : '설치중'}
                                </span>
                              ) : key === 'people' && !aiReadiness.any_ready ? (
                                <span className="text-[10px] text-[#636366]">미설치</span>
                              ) : (
                                badge != null &&
                                badge > 0 && (
                                  <span className="text-[11px] text-[#98989D] tabular-nums">
                                    {badge}
                                  </span>
                                )
                              )}
                            </button>

                            {key === 'people' && (!aiReadiness.all_ready || aiReadiness.any_busy || aiReadiness.has_error) && (
                              <div className="relative group px-1">
                                <button
                                  title="1회성으로 동작됩니다. 최초 1회 다운로드 후 오프라인으로 동작합니다."
                                  onClick={() => {
                                    if (aiReadiness.any_busy || aiReadiness.has_error) {
                                      setShowAIInstallModal(true)
                                    } else {
                                      triggerAIInstall('both')
                                    }
                                  }}
                                  className={`w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-[7px] text-[11px] font-medium transition ${
                                    aiReadiness.has_error && !aiReadiness.any_busy
                                      ? 'bg-[#FF453A]/15 hover:bg-[#FF453A]/25 text-[#FF6961]'
                                      : 'bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 text-[#409CFF]'
                                  }`}
                                >
                                  {aiReadiness.any_busy ? (
                                    <>
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                      설치 중 {Math.round(((aiReadiness.face.ready ? 100 : aiReadiness.face.percent ?? 0) + (aiReadiness.scene.ready ? 100 : aiReadiness.scene.percent ?? 0)) / 2)}% · 보기
                                    </>
                                  ) : aiReadiness.has_error ? (
                                    <>
                                      <AlertTriangle className="w-3 h-3" />
                                      설치 오류 · 로그 보기
                                    </>
                                  ) : (
                                    <>
                                      <Download className="w-3 h-3" />
                                      AI 모델 설치
                                    </>
                                  )}
                                </button>
                                {!aiReadiness.any_busy && !aiReadiness.has_error && (
                                  <div className="pointer-events-none opacity-0 group-hover:opacity-100 transition absolute left-1 top-full mt-1.5 w-52 rounded-lg border border-white/[0.12] bg-[#232328] px-2.5 py-2 text-[10px] leading-relaxed text-[#E5E5EA] shadow-xl z-40">
                                    1회성으로 동작됩니다. 최초 1회 설치 후에는 버튼이 사라지고 오프라인으로 동작합니다.
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}

                      {/* Expandable Year -> Month tree right inside 분류 · AI */}
                      {group.key === 'discover' && yearTree.length > 0 && (
                        <div className="pt-1 mt-1 border-t border-white/[0.05] space-y-0.5">
                          <button
                            type="button"
                            onClick={() => toggleNavGroup('year_tree')}
                            className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-[#98989D] hover:text-[#F5F5F7] transition"
                          >
                            <span className="inline-flex items-center gap-2">
                              <Calendar className="w-3.5 h-3.5 text-[#FF9F0A]" />
                              <span>연도 · 월별</span>
                            </span>
                            {collapsedGroups.year_tree ? (
                              <ChevronRight className="w-3 h-3" />
                            ) : (
                              <ChevronDown className="w-3 h-3" />
                            )}
                          </button>
                          {!collapsedGroups.year_tree && (
                            <div className="space-y-0.5 pl-1">
                              {yearTree.map((y) => {
                                const isYearOpen = Boolean(expandedSidebarYears[y.year])
                                const isYearActive =
                                  tab === 'timeline' &&
                                  filter.year === y.year &&
                                  filter.month == null
                                return (
                                  <div key={y.year} className="space-y-0.5">
                                    <div className="flex items-center gap-0.5">
                                      <button
                                        type="button"
                                        aria-label={`${y.year}년 월 펼치기`}
                                        onClick={() =>
                                          setExpandedSidebarYears((prev) => ({
                                            ...prev,
                                            [y.year]: !prev[y.year],
                                          }))
                                        }
                                        className="p-1 rounded hover:bg-white/[0.08] text-[#636366] hover:text-[#F5F5F7] shrink-0"
                                      >
                                        {isYearOpen ? (
                                          <ChevronDown className="w-3 h-3" />
                                        ) : (
                                          <ChevronRight className="w-3 h-3" />
                                        )}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setFilter({ year: y.year, stack_pairs: true })
                                          setTab('timeline')
                                        }}
                                        className={`flex-1 min-w-0 flex items-center justify-between px-2 py-1 rounded-[6px] text-[12px] transition ${
                                          isYearActive
                                            ? 'bg-white/[0.11] text-white font-medium'
                                            : 'text-[#D1D1D6] hover:bg-white/[0.05]'
                                        }`}
                                      >
                                        <span className="tabular-nums">{y.year}년</span>
                                        <span className="text-[10.5px] text-[#636366] tabular-nums">
                                          {y.total.toLocaleString()}
                                        </span>
                                      </button>
                                    </div>
                                    {isYearOpen && y.months.length > 0 && (
                                      <div className="pl-6 pr-1 pb-1 space-y-0.5">
                                        {y.months.map((m) => {
                                          const isMonthActive =
                                            tab === 'timeline' &&
                                            filter.year === y.year &&
                                            filter.month === m.month
                                          return (
                                            <button
                                              key={`${y.year}-${m.month}`}
                                              type="button"
                                              onClick={() => {
                                                setFilter({
                                                  year: y.year,
                                                  month: m.month,
                                                  stack_pairs: true,
                                                })
                                                setTab('timeline')
                                              }}
                                              className={`w-full flex items-center justify-between px-2 py-1 rounded-[5px] text-[11.5px] transition ${
                                                isMonthActive
                                                  ? 'bg-[#0A84FF]/25 text-[#64B5FF] font-medium'
                                                  : 'text-[#98989D] hover:bg-white/[0.05] hover:text-[#F5F5F7]'
                                              }`}
                                            >
                                              <span className="tabular-nums">{m.month}월</span>
                                              <span className="text-[10px] text-[#636366] tabular-nums">
                                                {m.count.toLocaleString()}
                                              </span>
                                            </button>
                                          )
                                        })}
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </nav>

          {/* DAS Storages */}
          <div className="pt-2 border-t border-white/[0.06] space-y-1">
            <div className="px-2.5 flex items-center justify-between text-[11px] font-semibold text-[#636366]">
              <button
                onClick={() => toggleNavGroup('storages')}
                className="flex items-center gap-1 hover:text-[#98989D] transition"
              >
                <span>DAS 스토리지</span>
              </button>
              <button
                onClick={() => setShowAddStorageModal(true)}
                className="text-[#98989D] hover:text-white"
                title="DAS 경로 추가"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
            {!collapsedGroups.storages &&
              (storages.length === 0 ? (
                <button
                  onClick={() => setShowAddStorageModal(true)}
                  className="w-full px-2.5 py-1.5 rounded-[7px] text-left text-xs text-[#0A84FF] hover:bg-white/[0.05] transition"
                >
                  + 경로 연결하기
                </button>
              ) : (
                <div className="space-y-0.5">
                  {storages.map((st) => (
                    <button
                      key={st.id}
                      onClick={() => {
                        setFilter({ storage_id: st.id, stack_pairs: true })
                        setTab('timeline')
                      }}
                      className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-[7px] text-[13px] transition ${
                        filter.storage_id === st.id && tab === 'timeline'
                          ? 'bg-white/[0.11] text-white font-medium'
                          : 'text-[#D1D1D6] hover:bg-white/[0.05]'
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                            st.status === 'online' ? 'bg-[#30D158]' : 'bg-[#636366]'
                          }`}
                        />
                        <span className="truncate">{st.name}</span>
                      </span>
                      <span className="text-[11px] text-[#636366] tabular-nums">
                        {st.item_count.toLocaleString()}
                      </span>
                    </button>
                  ))}
                </div>
              ))}
          </div>

          {/* Smart Categories */}
          {smartCategories.length > 0 && (
            <div className="pt-2 border-t border-white/[0.06] space-y-1">
              <button
                onClick={() => toggleNavGroup('smart')}
                className="w-full px-2.5 flex items-center justify-between text-[11px] font-semibold text-[#636366] hover:text-[#98989D]"
              >
                <span>스마트 카테고리</span>
                {collapsedGroups.smart ? (
                  <ChevronRight className="w-3 h-3" />
                ) : (
                  <ChevronDown className="w-3 h-3" />
                )}
              </button>
              {!collapsedGroups.smart && (
                <div className="space-y-0.5">
                  {smartCategories.map((sc) => (
                    <button
                      key={sc.id}
                      onClick={() => {
                        setFilter({ stack_pairs: true, ...sc.filter })
                        setTab('timeline')
                      }}
                      title={
                        describeFilterChips(sc.filter)
                          .map((c) => c.label)
                          .join(' · ') || sc.name
                      }
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[7px] text-[13px] text-[#D1D1D6] hover:bg-white/[0.05] transition"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-[#BF5AF2] shrink-0" />
                      <span className="truncate">{sc.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* System / Maintenance */}
          <div className="pt-2 border-t border-white/[0.06] space-y-0.5 text-[13px]">
            <button
              onClick={() => toggleNavGroup('system')}
              className="w-full px-2.5 py-1 flex items-center justify-between text-[11px] font-semibold text-[#636366] hover:text-[#98989D]"
            >
              <span>관리 · 시스템</span>
              {collapsedGroups.system ? (
                <ChevronRight className="w-3 h-3" />
              ) : (
                <ChevronDown className="w-3 h-3" />
              )}
            </button>
            {!collapsedGroups.system &&
              navGroups[3].items.map(({ key, label, icon: Icon, iconColor, badge }) => {
                const active = tab === key
                return (
                  <button
                    key={key}
                    onClick={() => setTab(key)}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[7px] transition ${
                      active
                        ? 'bg-white/[0.11] text-white font-medium'
                        : 'text-[#D1D1D6] hover:bg-white/[0.05]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className={`w-4 h-4 shrink-0 stroke-[1.8] ${iconColor}`} />
                      <span className="truncate">{label}</span>
                    </span>
                    {badge != null && badge > 0 && (
                      <span className="text-[11px] text-[#FF9F0A] tabular-nums">{badge}</span>
                    )}
                  </button>
                )
              })}
          </div>
        </div>

        {/* Quiet Local AI Status Footer */}
        <button
          disabled={!aiReadiness.any_ready && !aiReadiness.any_busy && !aiReadiness.has_error}
          onClick={() => {
            if (aiReadiness.any_busy || aiReadiness.has_error) {
              setShowAIInstallModal(true)
            } else {
              setTab('people')
            }
          }}
          className="px-4 py-3 border-t border-white/[0.06] text-left text-[11px] text-[#636366] hover:bg-white/[0.03] disabled:opacity-50 disabled:cursor-not-allowed transition"
        >
          <div className="flex items-center justify-between text-[#98989D] font-medium">
            <span>로컬 AI</span>
            <span
              className={`tabular-nums ${
                aiReadiness.has_error && !aiReadiness.any_busy
                  ? 'text-[#FF453A]'
                  : aiReadiness.any_busy
                    ? 'text-[#409CFF]'
                    : ''
              }`}
            >
              {aiReadiness.any_busy
                ? '설치 진행 중'
                : aiReadiness.has_error
                  ? '오류 · 로그 보기'
                  : aiReadiness.any_ready
                    ? `인물 ${aiStatus.named_people_count}명`
                    : '미설치'}
            </span>
          </div>
          <div className="mt-0.5 text-[10px] text-[#636366] tabular-nums">
            {aiReadiness.any_busy
              ? '클릭하여 단계별 진행 상태 보기'
              : aiReadiness.has_error
                ? '클릭하여 오류 로그 확인'
                : aiReadiness.any_ready
                  ? `얼굴 ${aiStatus.face_done_count}/${aiStatus.total_eligible} · 장면 ${aiStatus.scene_done_count}/${aiStatus.total_eligible}`
                  : '모델 설치 후 활성화'}
          </div>
        </button>
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 flex flex-col">
        <LazyErrorBoundary>
        <Suspense fallback={<LazyViewFallback />}>
        {tab === 'dashboard' && (
          <DashboardView
            storages={storages}
            indexerStatus={indexerStatus}
            isLocalClient={isLocalClient}
            onNavigateTab={setTab}
            onJumpWithFilter={(nextFilter, targetTab = 'timeline') => {
              setFilter(nextFilter)
              setTab(targetTab)
            }}
            onOpenDetail={(mid, ids) => {
              setDetailNavIds(ids)
              setDetailId(mid)
            }}
            onNotify={notify}
          />
        )}

        {tab === 'places' && (
          <div className="h-[calc(100vh-2.5rem)] w-full overflow-hidden">
            <MapPlacesView
              onOpenDetail={(mid, ids) => {
                setDetailNavIds(ids)
                setDetailId(mid)
              }}
              onJumpWithFilter={(nextFilter, targetTab = 'timeline') => {
                setFilter(nextFilter)
                setTab(targetTab)
              }}
            />
          </div>
        )}

        {/* Apple Photos Gallery / RAW Views */}
        {(tab === 'timeline' || tab === 'raw') && (
          <>
            <header className="sticky top-0 z-20 border-b border-white/[0.07] bg-[#111113]/88 backdrop-blur-xl px-6 py-2.5 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {/* macOS Search Field */}
                <div className="relative flex-1 min-w-[220px] max-w-md">
                  {loadingMedia || searchInput.trim() !== (filter.q || '') ? (
                    <Loader2 className="w-3.5 h-3.5 text-[#0A84FF] animate-spin absolute left-3 top-1/2 -translate-y-1/2" />
                  ) : (
                    <Search className="w-3.5 h-3.5 text-[#636366] absolute left-3 top-1/2 -translate-y-1/2" />
                  )}
                  <input
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder={
                      semanticMode
                        ? 'AI 장면 검색 (바다 노을, 카페, 눈 오는 산...)'
                        : '검색 (#태그, 장소, 인물, 카메라, 파일명)'
                    }
                    className={`w-full rounded-lg bg-white/[0.06] border pl-8 pr-16 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] transition ${
                      semanticMode
                        ? 'border-[#0A84FF]/70 bg-[#0A84FF]/[0.07]'
                        : 'border-white/[0.07] focus:border-white/[0.2]'
                    }`}
                  />
                  <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                    {(loadingMedia || searchInput.trim() !== (filter.q || '')) && (
                      <span className="text-[10px] text-[#64B5FF] font-medium">검색 중…</span>
                    )}
                    {searchInput && (
                      <button
                        onClick={() => setSearchInput('')}
                        className="text-[#636366] hover:text-white"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {tab === 'timeline' && (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => {
                        const next = !showTagPicker
                        setShowTagPicker(next)
                        if (next && !facets) {
                          api.getFacets().then(setFacets).catch(() => {})
                        }
                      }}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                        (filter.tag_ids?.length ?? 0) > 0 || showTagPicker
                          ? 'bg-[#30D158]/15 text-[#30D158] font-medium'
                          : 'bg-white/[0.06] text-[#98989D] hover:text-[#F5F5F7]'
                      }`}
                    >
                      <Hash className="w-3 h-3" />
                      태그
                      {(filter.tag_ids?.length ?? 0) > 0 ? ` (${filter.tag_ids!.length})` : ''}
                    </button>
                    {showTagPicker && (
                      <div className="absolute left-0 top-full mt-1.5 w-80 rounded-xl border border-white/[0.12] bg-[#1C1C20] shadow-2xl p-3 space-y-2.5 z-40">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-[#F5F5F7]">
                            해시태그 다중 선택
                          </span>
                          <div className="inline-flex items-center rounded-md bg-white/[0.06] p-[2px] text-[10.5px]">
                            <button
                              type="button"
                              onClick={() => setFilter((f) => ({ ...f, tag_match: 'and' }))}
                              className={`px-2 py-0.5 rounded-[4px] transition ${
                                (filter.tag_match || 'and') === 'and'
                                  ? 'bg-[#0A84FF] text-white font-medium'
                                  : 'text-[#98989D] hover:text-white'
                              }`}
                              title="선택한 태그를 모두 포함하는 사진"
                            >
                              AND (모두)
                            </button>
                            <button
                              type="button"
                              onClick={() => setFilter((f) => ({ ...f, tag_match: 'or' }))}
                              className={`px-2 py-0.5 rounded-[4px] transition ${
                                filter.tag_match === 'or'
                                  ? 'bg-[#30D158] text-[#111113] font-medium'
                                  : 'text-[#98989D] hover:text-white'
                              }`}
                              title="선택한 태그 중 하나라도 포함하는 사진"
                            >
                              OR (하나 이상)
                            </button>
                          </div>
                        </div>
                        <input
                          value={tagPickerQuery}
                          onChange={(e) => setTagPickerQuery(e.target.value)}
                          placeholder="인물·장면·장소 태그 검색..."
                          className="w-full rounded-lg bg-white/[0.06] border border-white/[0.08] px-2.5 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                        />
                        <div className="flex flex-wrap gap-1 text-[10.5px]">
                          {(
                            [
                              ['all', '전체'],
                              ['person', '인물'],
                              ['scene', 'AI 장면'],
                              ['place', '장소'],
                              ['user', '사용자'],
                              ['folder', '폴더'],
                            ] as const
                          ).map(([cat, label]) => (
                            <button
                              key={cat}
                              type="button"
                              onClick={() => setTagPickerCat(cat)}
                              className={`px-2 py-0.5 rounded-md transition ${
                                tagPickerCat === cat
                                  ? 'bg-white/[0.16] text-white font-medium'
                                  : 'bg-white/[0.05] text-[#98989D] hover:text-white'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        <div className="max-h-56 overflow-y-auto flex flex-wrap gap-1.5 pt-0.5">
                          {(facets?.tags || [])
                            .filter((t) => {
                              if (tagPickerCat !== 'all' && t.category !== tagPickerCat) return false
                              const q = tagPickerQuery.trim().toLowerCase().replace(/^#/, '')
                              if (q && !t.name.toLowerCase().includes(q)) return false
                              return true
                            })
                            .slice(0, 120)
                            .map((t) => {
                              const selected = filter.tag_ids?.includes(t.id) ?? false
                              return (
                                <button
                                  key={t.id}
                                  type="button"
                                  onClick={() =>
                                    setFilter((prev) => {
                                      const curr = prev.tag_ids ?? []
                                      const next = selected
                                        ? curr.filter((id) => id !== t.id)
                                        : [...curr, t.id]
                                      return {
                                        ...prev,
                                        tag_ids: next.length > 0 ? next : undefined,
                                        tag_match: next.length > 1 ? prev.tag_match || 'and' : undefined,
                                      }
                                    })
                                  }
                                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition ${
                                    selected
                                      ? 'bg-[#30D158]/20 text-[#30D158] border border-[#30D158]/40 font-medium'
                                      : 'bg-white/[0.06] text-[#D1D1D6] hover:bg-white/[0.11] border border-transparent'
                                  }`}
                                >
                                  #{t.name}
                                  <span className="text-[10px] opacity-70 tabular-nums">{t.count}</span>
                                </button>
                              )
                            })}
                          {!facets && (
                            <div className="text-[11px] text-[#98989D] py-3 w-full text-center">
                              태그 불러오는 중…
                            </div>
                          )}
                        </div>
                        <div className="flex items-center justify-between pt-1 border-t border-white/[0.07] text-[11px]">
                          <button
                            type="button"
                            onClick={() =>
                              setFilter((f) => ({ ...f, tag_ids: undefined, tag_match: undefined }))
                            }
                            className="text-[#98989D] hover:text-white"
                          >
                            선택 초기화
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowTagPicker(false)}
                            className="px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium"
                          >
                            닫기
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {tab === 'timeline' && (
                  <button
                    disabled={!aiReadiness.scene.ready || aiReadiness.any_busy}
                    onClick={() => setSemanticMode((v) => !v)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                      !aiReadiness.scene.ready || aiReadiness.any_busy
                        ? 'opacity-35 cursor-not-allowed bg-white/[0.04] text-[#636366]'
                        : semanticMode
                          ? 'bg-[#0A84FF] text-white font-medium'
                          : 'bg-white/[0.06] hover:bg-white/[0.11] text-[#D1D1D6]'
                    }`}
                    title={
                      aiReadiness.scene.ready && !aiReadiness.any_busy
                        ? 'SigLIP 2 로컬 AI 의미 검색'
                        : 'SigLIP 2 AI 모델 설치 및 업데이트 완료 후 사용할 수 있습니다.'
                    }
                  >
                    <Sparkles className="w-3 h-3" />
                    AI 검색
                  </button>
                )}

                {/* Media Type Multi-Select Filter */}
                {tab === 'timeline' && (
                  <div
                    className="flex items-center rounded-lg bg-white/[0.06] p-[2px] text-xs"
                    title="사진·RAW·동영상 중복 선택 가능"
                  >
                    {(
                      [
                        [undefined, '전체'],
                        ['photo', '사진'],
                        ['raw', 'RAW'],
                        ['video', '동영상'],
                      ] as const
                    ).map(([mt, label]) => {
                      const activeTypes = parseMediaTypes(filter.media_type)
                      const isActive = mt === undefined ? activeTypes.length === 0 : activeTypes.includes(mt)
                      return (
                        <button
                          key={label}
                          type="button"
                          aria-pressed={isActive}
                          onClick={() =>
                            setFilter((f) => ({ ...f, media_type: toggleMediaType(f.media_type, mt) }))
                          }
                          className={`px-2.5 py-1 rounded-[6px] transition ${
                            isActive
                              ? 'bg-white/[0.14] text-white font-medium shadow-sm'
                              : 'text-[#98989D] hover:text-[#F5F5F7]'
                          }`}
                        >
                          {label}
                        </button>
                      )
                    })}
                  </div>
                )}

                <button
                  onClick={() =>
                    setFilter((f) => ({ ...f, favorite: f.favorite ? undefined : true }))
                  }
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                    filter.favorite
                      ? 'bg-[#FF453A]/15 text-[#FF453A]'
                      : 'bg-white/[0.06] text-[#98989D] hover:text-[#F5F5F7]'
                  }`}
                >
                  <Heart className={`w-3.5 h-3.5 ${filter.favorite ? 'fill-[#FF453A]' : ''}`} />
                  즐겨찾기
                </button>

                <button
                  onClick={() =>
                    setFilter((f) => ({
                      ...f,
                      pick_flag: f.pick_flag === 'pick' ? undefined : 'pick',
                    }))
                  }
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                    filter.pick_flag === 'pick'
                      ? 'bg-[#30D158]/20 text-[#30D158] font-medium'
                      : 'bg-white/[0.06] text-[#98989D] hover:text-[#F5F5F7]'
                  }`}
                  title="잘 나온 A컷(선별·Pick) 표시된 사진만 보기"
                >
                  <Flag className="w-3 h-3" />
                  선별
                </button>

                <button
                  onClick={() =>
                    setFilter((f) => ({
                      ...f,
                      pick_flag: f.pick_flag === 'reject' ? undefined : 'reject',
                    }))
                  }
                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition ${
                    filter.pick_flag === 'reject'
                      ? 'bg-[#FF453A]/20 text-[#FF6961] font-medium'
                      : 'bg-white/[0.06] text-[#98989D] hover:text-[#F5F5F7]'
                  }`}
                  title="제외(Reject) 표시된 사진만 모아보기"
                >
                  <X className="w-3 h-3" />
                  제외
                </button>

                <select
                  value={filter.min_rating || 0}
                  onChange={(e) => {
                    const v = Number(e.target.value)
                    setFilter((f) => ({ ...f, min_rating: v > 0 ? v : undefined }))
                  }}
                  className="rounded-lg bg-white/[0.06] border border-white/[0.07] px-2.5 py-1.5 text-xs text-[#D1D1D6]"
                >
                  <option value={0}>별점 전체</option>
                  <option value={1}>★ 1+</option>
                  <option value={3}>★ 3+</option>
                  <option value={4}>★ 4+</option>
                  <option value={5}>★ 5</option>
                </select>

                {tab === 'timeline' && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-[#98989D] cursor-pointer px-1">
                    <input
                      type="checkbox"
                      checked={filter.stack_pairs !== false}
                      onChange={(e) =>
                        setFilter((f) => ({ ...f, stack_pairs: e.target.checked }))
                      }
                      className="accent-[#0A84FF]"
                    />
                    RAW+JPG 묶기
                  </label>
                )}

                <label className="inline-flex items-center gap-1.5 text-xs text-[#98989D] cursor-pointer px-1">
                  <input type="checkbox" checked={stackSimilar} className="accent-[#0A84FF]"
                    onChange={(e) => {
                      setSelectedIds(new Set())
                      lastSelectedIdxRef.current = null
                      setStackSimilar(e.target.checked)
                    }} />
                  비슷한 사진 묶기
                </label>
                <div className="flex items-center gap-2 ml-auto">
                  {/* Apple Photos–style Thumbnail Size Slider + Aspect Ratio Toggle */}
                  <div
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.06] border border-white/[0.07] px-2 py-1"
                    title={`썸네일 크기 ${tileSize}px`}
                  >
                    <button
                      type="button"
                      onClick={() => setTileSize((s) => Math.max(100, s - 20))}
                      disabled={tileSize <= 100}
                      aria-label="사진 작게"
                      className="p-0.5 rounded hover:bg-white/[0.1] text-[#98989D] hover:text-white disabled:opacity-35 transition"
                    >
                      <Minus className="w-3 h-3" />
                    </button>
                    <input
                      type="range"
                      min={100}
                      max={380}
                      step={20}
                      value={tileSize}
                      onChange={(e) => setTileSize(Number(e.target.value))}
                      aria-label="사진 크기 조절"
                      className="w-20 sm:w-24 accent-[#0A84FF] cursor-pointer h-1"
                    />
                    <button
                      type="button"
                      onClick={() => setTileSize((s) => Math.min(380, s + 20))}
                      disabled={tileSize >= 380}
                      aria-label="사진 크게"
                      className="p-0.5 rounded hover:bg-white/[0.1] text-[#98989D] hover:text-white disabled:opacity-35 transition"
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                    <span className="w-px h-3.5 bg-white/[0.1] mx-0.5" />
                    <button
                      type="button"
                      onClick={() => setTileFit((f) => (f === 'cover' ? 'contain' : 'cover'))}
                      aria-label={tileFit === 'cover' ? '원본 비율로 보기' : '정사각형으로 채우기'}
                      title={tileFit === 'cover' ? '원본 비율로 보기' : '정사각형으로 채우기'}
                      className={`p-0.5 rounded transition ${
                        tileFit === 'contain'
                          ? 'bg-[#0A84FF]/25 text-[#409CFF]'
                          : 'text-[#98989D] hover:text-white hover:bg-white/[0.1]'
                      }`}
                    >
                      {tileFit === 'contain' ? (
                        <Maximize2 className="w-3 h-3" />
                      ) : (
                        <Square className="w-3 h-3" />
                      )}
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      setFilter((f) => ({
                        ...f,
                        sort: f.sort === 'oldest' ? 'newest' : 'oldest',
                      }))
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] border border-white/[0.08] text-xs text-[#E5E5EA] transition"
                    title="날짜 정렬 방향 전환"
                  >
                    <Calendar className="w-3.5 h-3.5 text-[#98989D]" />
                    {filter.sort === 'oldest' ? '오래된순 ↑' : '최신순 ↓'}
                  </button>

                  {hasActiveFilters && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openSaveToAlbumModal('filter')}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 border border-[#0A84FF]/35 text-[#64B5FF] text-xs font-medium transition"
                        title={`현재 필터 결과 전체(${total.toLocaleString()}장)를 새 앨범이나 기존 앨범에 담습니다.`}
                      >
                        <Layers className="w-3.5 h-3.5" />
                        필터 전체 앨범에 저장
                      </button>
                      <button
                        type="button"
                        onClick={openSmartFilterModal}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#BF5AF2]/15 hover:bg-[#BF5AF2]/25 border border-[#BF5AF2]/35 text-[#DA8FFF] text-xs font-medium transition"
                        title="현재 필터 조건 자체를 스마트 카테고리로 저장합니다 (새 사진 자동 반영)."
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        스마트 필터 저장
                      </button>
                      <button
                        onClick={() => {
                          setSearchInput('')
                          setSemanticMode(false)
                          setFilter({ stack_pairs: true })
                        }}
                        className="px-2 py-1.5 rounded-lg text-[#98989D] hover:text-white text-xs"
                      >
                        초기화
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* RAW Summary Sub-bar */}
              {tab === 'raw' && rawSummary && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-medium text-[#F5F5F7] tabular-nums">
                      RAW {rawSummary.summary.total_raw.toLocaleString()}장 ·{' '}
                      {formatBytes(rawSummary.summary.total_bytes)}
                    </span>
                    <div className="flex items-center rounded-md bg-white/[0.06] p-[2px]">
                      {(
                        [
                          [undefined, `전체 (${rawSummary.summary.total_raw})`],
                          ['paired', `쌍 (${rawSummary.summary.paired_count})`],
                          ['raw_only', `단독 (${rawSummary.summary.raw_only_count})`],
                        ] as const
                      ).map(([pf, lbl]) => (
                        <button
                          key={lbl}
                          onClick={() => setFilter((f) => ({ ...f, raw_pair_filter: pf }))}
                          className={`px-2 py-0.5 rounded text-[11px] ${
                            filter.raw_pair_filter === pf
                              ? 'bg-white/[0.14] text-white font-medium'
                              : 'text-[#98989D] hover:text-white'
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      onClick={() => setFilter((f) => ({ ...f, raw_ext: undefined }))}
                      className={`px-2 py-0.5 rounded text-[11px] ${
                        !filter.raw_ext
                          ? 'bg-[#0A84FF] text-white font-medium'
                          : 'bg-white/[0.06] text-[#98989D] hover:text-white'
                      }`}
                    >
                      전체 포맷
                    </button>
                    {rawSummary.by_ext.map((e) => (
                      <button
                        key={e.ext}
                        onClick={() => setFilter((f) => ({ ...f, raw_ext: e.ext }))}
                        className={`px-2 py-0.5 rounded text-[11px] tabular-nums ${
                          filter.raw_ext === e.ext
                            ? 'bg-[#0A84FF] text-white font-medium'
                            : 'bg-white/[0.06] text-[#D1D1D6] hover:bg-white/[0.11]'
                        }`}
                      >
                        {e.ext.replace('.', '').toUpperCase()} {e.count}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Active Scope Filter Chips (Storage / Album / Person / Place / GPS Source / Camera / Lens) */}
              {(filter.storage_id != null && filter.dir_path == null) ||
              filter.album_id != null ||
              filter.person_id != null ||
              (filter.tag_ids?.length ?? 0) > 0 ||
              filter.place_country ||
              filter.gps_source ||
              filter.camera_model ||
              filter.lens_model ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
                  {filter.storage_id != null && filter.dir_path == null && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#0A84FF]/15 text-[#64B5FF]">
                      스토리지: {storages.find((s) => s.id === filter.storage_id)?.name || `#${filter.storage_id}`}
                      <button
                        type="button"
                        onClick={() => setFilter((f) => ({ ...f, storage_id: undefined }))}
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  {filter.album_id != null && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          restoreAlbumScrollRef.current = true
                          setAlbumInnerView('all')
                          setRenamingAlbumId(null)
                          setTab('albums')
                        }}
                        className="shrink-0 inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-white/[0.09] hover:bg-white/[0.16] text-[#F5F5F7] text-[11px] font-medium transition"
                      >
                        ← 앨범 목록
                      </button>
                      {renamingAlbumId === filter.album_id ? (
                        <div className="inline-flex items-center gap-1">
                          <input
                            autoFocus
                            aria-label="새 앨범 이름 입력"
                            value={renamingAlbumName}
                            onChange={(e) => setRenamingAlbumName(e.target.value)}
                            disabled={savingAlbumRename}
                            onKeyDown={(e) => {
                              if (isImeComposing(e)) return
                              if (e.key === 'Enter') void handleSaveAlbumRename(filter.album_id!)
                              else if (e.key === 'Escape') setRenamingAlbumId(null)
                            }}
                            className="w-44 rounded-md bg-[#111113] border border-[#0A84FF] px-2 py-0.5 text-[11px] text-[#F5F5F7]"
                          />
                          <button
                            type="button"
                            disabled={savingAlbumRename || !renamingAlbumName.trim()}
                            onClick={() => void handleSaveAlbumRename(filter.album_id!)}
                            className="px-2 py-0.5 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white text-[11px] font-medium"
                          >
                            저장
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingAlbumId(null)}
                            className="px-1.5 py-0.5 rounded-md bg-white/[0.07] hover:bg-white/[0.14] text-[#AEAEB2] text-[11px]"
                          >
                            취소
                          </button>
                        </div>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FF375F]/15 text-[#FF6482]">
                          앨범: {albums.find((a) => a.id === filter.album_id)?.name || `#${filter.album_id}`}
                          <button
                            type="button"
                            onClick={() => {
                              const currentAlb = albums.find((a) => a.id === filter.album_id)
                              setRenamingAlbumId(filter.album_id!)
                              setRenamingAlbumName(currentAlb?.name || '')
                            }}
                            aria-label="현재 앨범 이름 변경"
                            title="앨범 이름 변경"
                            className="hover:text-white transition"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setAlbumInnerView('all')
                              setRenamingAlbumId(null)
                              setFilter((f) => ({
                                ...f,
                                album_id: undefined,
                                dir_path: undefined,
                                storage_id: undefined,
                              }))
                            }}
                            aria-label="앨범 필터 해제"
                            title="앨범 필터 해제"
                            className="hover:text-white"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      )}
                      {albumFolders.length > 0 && (
                        <div className="inline-flex items-center rounded-md bg-white/[0.06] p-[2px]">
                          <button
                            type="button"
                            onClick={() => {
                              setAlbumInnerView('all')
                              setFilter((f) => ({ ...f, dir_path: undefined, storage_id: undefined }))
                            }}
                            className={`px-2 py-0.5 rounded-[4px] transition ${
                              albumInnerView === 'all'
                                ? 'bg-white/[0.14] text-white font-medium'
                                : 'text-[#98989D] hover:text-white'
                            }`}
                          >
                            전체 보기
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setAlbumInnerView('folders')
                              setFilter((f) => ({ ...f, dir_path: undefined, storage_id: undefined }))
                            }}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] transition ${
                              albumInnerView === 'folders'
                                ? 'bg-white/[0.14] text-white font-medium'
                                : 'text-[#98989D] hover:text-white'
                            }`}
                          >
                            <Folder className="w-3 h-3" />
                            폴더별 보기 ({albumFolders.length})
                          </button>
                        </div>
                      )}
                      {(() => {
                        const activeAlbum = albums.find((a) => a.id === filter.album_id)
                        const ruleCount = activeAlbum?.rules?.length ?? 0
                        return (
                          <>
                            <button
                              type="button"
                              onClick={() => setShowAlbumRulesPanel((v) => !v)}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border transition ${
                                showAlbumRulesPanel || ruleCount > 0
                                  ? 'bg-[#0A84FF]/15 border-[#0A84FF]/35 text-[#64B5FF] hover:bg-[#0A84FF]/25'
                                  : 'bg-white/[0.06] border-white/[0.08] text-[#AEAEB2] hover:text-white'
                              }`}
                            >
                              <Layers className="w-3 h-3" />
                              연동 조건{ruleCount > 0 ? ` (${ruleCount})` : ''}
                            </button>
                            {activeAlbum?.cover_media_id != null && (
                              <button
                                type="button"
                                onClick={() => void handleSetAlbumCover(activeAlbum.id, null)}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FFD60A]/15 hover:bg-[#FFD60A]/25 border border-[#FFD60A]/35 text-[#FFD60A] transition"
                                title="수동 지정한 앨범 대표 사진(베스트샷)을 해제하고 자동 선택으로 되돌립니다"
                              >
                                <Star className="w-3 h-3 fill-[#FFD60A]" />
                                대표 해제 (자동)
                              </button>
                            )}
                            {isLocalClient && activeAlbum && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPublicShareTarget({
                                    albumId: activeAlbum.id,
                                    sourceLabel: `앨범 ‘${activeAlbum.name}’`,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#64D2FF]/15 hover:bg-[#64D2FF]/25 border border-[#64D2FF]/35 text-[#64D2FF] transition"
                                title="이 앨범의 사진을 만료 링크로 외부 공유합니다"
                              >
                                <Link2 className="w-3 h-3" />
                                링크 공유
                              </button>
                            )}
                          </>
                        )
                      })()}
                    </>
                  )}
                  {filter.person_id != null && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#BF5AF2]/20 text-[#DA8FFF]">
                      인물: {activePersonName || `#${filter.person_id}`}
                      <button
                        type="button"
                        onClick={() => {
                          setActivePersonName(null)
                          setFilter((f) => ({ ...f, person_id: undefined }))
                        }}
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  {filter.place_country && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#30D158]/15 text-[#30D158]">
                      장소: {[filter.place_country, filter.place_admin1, filter.place_admin2].filter(Boolean).join(' · ')}
                      <button
                        type="button"
                        onClick={() =>
                          setFilter((f) => ({
                            ...f,
                            place_country: undefined,
                            place_admin1: undefined,
                            place_admin2: undefined,
                          }))
                        }
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  {filter.gps_source && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#AF52DE]/20 text-[#DA8FFF]">
                      위치 출처:{' '}
                      {filter.gps_source === 'ai_estimated'
                        ? 'AI 위치 추정 (GeoCLIP)'
                        : filter.gps_source === 'inferred_folder'
                          ? '폴더 기반 위치 분류'
                          : filter.gps_source === 'none'
                            ? 'GPS 없음'
                            : filter.gps_source === 'inferred_time'
                              ? '시간 보간'
                              : 'EXIF GPS'}
                      <button
                        type="button"
                        onClick={() => setFilter((f) => ({ ...f, gps_source: undefined }))}
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  {filter.camera_model && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.1] text-[#F5F5F7]">
                      카메라: {filter.camera_model}
                      <button
                        type="button"
                        onClick={() => setFilter((f) => ({ ...f, camera_model: undefined }))}
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  {filter.lens_model && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#BF5AF2]/15 text-[#DA8FFF]">
                      렌즈: {filter.lens_model}
                      <button
                        type="button"
                        onClick={() => setFilter((f) => ({ ...f, lens_model: undefined }))}
                        className="hover:text-white"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  {(filter.tag_ids?.length ?? 0) > 0 && (
                    <>
                      {filter.tag_ids!.map((tid) => {
                        const tagObj = facets?.tags.find((t) => t.id === tid)
                        return (
                          <span
                            key={`active-tag-${tid}`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#30D158]/15 text-[#30D158]"
                          >
                            #{tagObj?.name || tid}
                            <button
                              type="button"
                              onClick={() =>
                                setFilter((prev) => {
                                  const next = (prev.tag_ids ?? []).filter((id) => id !== tid)
                                  return {
                                    ...prev,
                                    tag_ids: next.length > 0 ? next : undefined,
                                    tag_match: next.length > 1 ? prev.tag_match : undefined,
                                  }
                                })
                              }
                              className="hover:text-white"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        )
                      })}
                      {filter.tag_ids!.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setFilter((f) => ({
                              ...f,
                              tag_match: f.tag_match === 'or' ? 'and' : 'or',
                            }))
                          }
                          className={`px-2 py-0.5 rounded-md font-medium transition ${
                            filter.tag_match === 'or'
                              ? 'bg-[#30D158]/25 text-[#30D158]'
                              : 'bg-[#0A84FF]/20 text-[#64B5FF]'
                          }`}
                          title="클릭하여 AND(모두 포함) / OR(하나라도 포함) 전환"
                        >
                          {filter.tag_match === 'or' ? 'OR (하나 이상)' : 'AND (모두 포함)'}
                        </button>
                      )}
                    </>
                  )}
                </div>
              ) : null}

              {/* In-Album Linked Conditions Panel */}
              {filter.album_id != null && showAlbumRulesPanel && (() => {
                const activeAlbum = albums.find((a) => a.id === filter.album_id)
                if (!activeAlbum) return null
                const rules = activeAlbum.rules || []
                return (
                  <div
                    role="region"
                    aria-label="앨범 연동 조건"
                    className="rounded-xl border border-[#0A84FF]/25 bg-[#161820] px-3.5 py-3 space-y-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Layers className="w-3.5 h-3.5 text-[#64B5FF]" />
                        <span className="font-semibold text-[#F5F5F7]">
                          ‘{activeAlbum.name}’ 연동 · 자동 추가 조건 ({rules.length}개)
                        </span>
                        <span className="text-[11px] text-[#98989D]">
                          기존 사진과 조건은 누적 유지됩니다
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setLastAppendAlbumId(String(activeAlbum.id))
                            setQuickTargetAlbumId(String(activeAlbum.id))
                            setTab('directories')
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-white text-[11px] font-medium transition"
                        >
                          <Plus className="w-3 h-3" />
                          폴더 더 추가
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowAlbumRulesPanel(false)}
                          aria-label="연동 조건 패널 닫기"
                          className="p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-white"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {rules.length === 0 ? (
                      <div className="text-[11px] text-[#98989D] py-1">
                        아직 자동 추가 조건이 없습니다. 우측 <strong>「폴더 더 추가」</strong>를 눌러 폴더를 연결하거나, 필터 검색 후 「앨범에 저장」으로 조건을 누적할 수 있습니다.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {rules.map((rule) => {
                          const chips = describeFilterChips(rule.filter)
                          const hasDir = rule.filter.dir_path != null
                          return (
                            <div
                              key={rule.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#111115] border border-white/[0.07] px-3 py-2"
                            >
                              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                {chips.length > 0 ? (
                                  chips.map((c, idx) => (
                                    <span
                                      key={`${rule.id}-${idx}`}
                                      className={`px-2 py-0.5 rounded text-[11px] font-medium ${c.className}`}
                                    >
                                      {c.label}
                                    </span>
                                  ))
                                ) : (
                                  <span className="text-[#AEAEB2]">조건 #{rule.id}</span>
                                )}
                                {hasDir && (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      try {
                                        const res = await api.updateAlbumRule(activeAlbum.id, rule.id, {
                                          recursive: !rule.recursive,
                                        })
                                        notify(
                                          `하위 폴더 포함을 ${!rule.recursive ? '켰습니다' : '껐습니다'} (+${res.added_count.toLocaleString()}장 / 총 ${res.total_in_album.toLocaleString()}장)`,
                                        )
                                        const alb = await api.listAlbums()
                                        setAlbums(alb.albums)
                                        void loadMedia(true)
                                      } catch (e) {
                                        notify(e instanceof Error ? e.message : '조건 변경 실패')
                                      }
                                    }}
                                    className={`px-2 py-0.5 rounded text-[10.5px] border transition ${
                                      rule.recursive
                                        ? 'bg-[#30D158]/15 border-[#30D158]/35 text-[#30D158]'
                                        : 'bg-white/[0.05] border-white/[0.1] text-[#98989D] hover:text-white'
                                    }`}
                                    title="클릭하여 하위 폴더 포함 여부 전환"
                                  >
                                    {rule.recursive ? '하위 폴더 포함 ✓' : '현재 폴더만'}
                                  </button>
                                )}
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditRuleError(null)
                                    if (directories.length === 0) {
                                      api.getDirectories().then((d) => setDirectories(d.directories)).catch(() => {})
                                    }
                                    setEditingAlbumRule({
                                      albumId: activeAlbum.id,
                                      albumName: activeAlbum.name,
                                      ruleId: rule.id,
                                      filter: { ...rule.filter },
                                      recursive: Boolean(rule.recursive),
                                    })
                                  }}
                                  className="px-2 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.14] text-[#64B5FF] text-[11px] font-medium transition"
                                >
                                  수정
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const ok = await confirmAction({
                                      title: '자동 추가 중단',
                                      message: '이 조건의 자동 추가를 중단할까요?\n이미 앨범에 담긴 사진은 유지됩니다.',
                                      confirmLabel: '연동 해제',
                                      destructive: true,
                                    })
                                    if (!ok) return
                                    try {
                                      await api.unlinkAlbum(activeAlbum.id, rule.id)
                                      const alb = await api.listAlbums()
                                      setAlbums(alb.albums)
                                      notify('연동 조건을 해제했습니다. (기존 사진 유지)')
                                    } catch {
                                      notify('연동을 해제하지 못했습니다.')
                                    }
                                  }}
                                  className="px-2 py-1 rounded-md bg-white/[0.05] hover:bg-[#FF453A]/20 text-[#FF6961] text-[11px] transition"
                                >
                                  연동 해제
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })()}

              {/* Active Year / Month Bar */}
              {filter.year != null && (
                <div className="flex items-center justify-between rounded-lg bg-white/[0.05] px-3 py-1.5 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <Calendar className="w-3.5 h-3.5 text-[#FF9F0A] shrink-0" />
                    <span className="text-[#F5F5F7] font-medium tabular-nums">
                      {filter.year}년 {filter.month != null ? `${filter.month}월` : '전체'}
                    </span>
                    <span className="text-[#636366] tabular-nums">
                      ({total.toLocaleString()}항목)
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {filter.month != null && (
                      <button
                        type="button"
                        onClick={() => setFilter((f) => ({ ...f, month: undefined }))}
                        className="px-2 py-0.5 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-[11px] text-[#D1D1D6]"
                      >
                        {filter.year}년 전체 보기
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setFilter((f) => ({ ...f, year: undefined, month: undefined }))
                      }
                      aria-label="날짜 필터 해제"
                      className="text-[#98989D] hover:text-white"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* Active Directory Bar with Back to Folders & Open in Finder */}
              {filter.dir_path != null && filter.storage_id != null && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/[0.05] px-3 py-1.5 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    {filter.album_id != null && albumInnerView === 'folders' ? (
                      <button
                        type="button"
                        onClick={() =>
                          setFilter((f) => ({ ...f, dir_path: undefined, storage_id: undefined }))
                        }
                        className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.08] hover:bg-white/[0.14] text-[#F5F5F7] text-[11px] font-medium transition"
                      >
                        ← 폴더 목록
                      </button>
                    ) : filter.album_id == null ? (
                      <button
                        type="button"
                        onClick={() => {
                          restoreFolderScrollRef.current = true
                          setTab('directories')
                        }}
                        className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/[0.09] hover:bg-white/[0.16] text-[#F5F5F7] text-[11px] font-medium transition"
                      >
                        ← 폴더 목록으로 돌아가기
                        {Object.keys(folderPicked).length > 0 && (
                          <span className="px-1.5 py-0.2 rounded-full bg-[#0A84FF]/25 text-[#64B5FF] text-[10px] tabular-nums">
                            선택 {Object.keys(folderPicked).length}
                          </span>
                        )}
                      </button>
                    ) : null}
                    <span className="font-mono text-[#E5E5EA] truncate">
                      /{filter.dir_path || '루트'}{' '}
                      <span className="text-[#636366]">({total.toLocaleString()})</span>
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {filter.album_id == null && quickTargetAlbumId && (() => {
                      const qAlb = albums.find((a) => String(a.id) === quickTargetAlbumId)
                      if (!qAlb) return null
                      return (
                        <button
                          type="button"
                          disabled={quickAppendingFolders}
                          onClick={() =>
                            handleQuickAppendFolders(
                              qAlb.id,
                              [{ storage_id: filter.storage_id!, dir_path: filter.dir_path! }],
                              false,
                            )
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#30D158]/18 hover:bg-[#30D158]/28 border border-[#30D158]/35 text-[#30D158] text-[11px] font-medium disabled:opacity-45 transition"
                        >
                          <Plus className="w-3 h-3" />
                          ‘{qAlb.name}’에 누적 추가
                        </button>
                      )
                    })()}
                    {isLocalClient && (
                      <button
                        onClick={() =>
                          openCurrentFolderInFinder(filter.storage_id!, filter.dir_path!)
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-white text-[11px] font-medium"
                      >
                        <FolderOpen className="w-3 h-3" />
                        Finder에서 열기
                      </button>
                    )}
                    <button
                      onClick={() =>
                        setFilter((f) => ({ ...f, dir_path: undefined, storage_id: undefined }))
                      }
                      className="text-[#98989D] hover:text-white"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </header>

            {/* Edge-to-Edge Apple Photos Grid (or Inside-Album Folder Albums Grid) */}
            <div className="px-6 py-5 flex-1 space-y-6">
              {tab === 'timeline' &&
              filter.album_id != null &&
              albumInnerView === 'folders' &&
              filter.dir_path == null ? (
                albumFolders.length === 0 ? (
                  <div className="mt-20 text-center text-xs text-[#636366]">
                    이 앨범에 표시할 폴더가 없습니다.
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between text-[11px] text-[#98989D] tabular-nums">
                      <span>폴더 {albumFolders.length.toLocaleString()}개</span>
                      <span>폴더를 클릭하면 해당 폴더의 사진만 봅니다</span>
                    </div>
                    <div
                      className="grid gap-4"
                      style={{
                        gridTemplateColumns: `repeat(auto-fill, minmax(${albumTileSize}px, 1fr))`,
                      }}
                    >
                      {albumFolders.map((d) => {
                        const clean = (d.dir_path || '').replace(/^\/+|\/+$/g, '')
                        const parts = clean ? clean.split('/').filter(Boolean) : []
                        const folderTitle = parts.length > 0 ? parts[parts.length - 1] : d.storage_name
                        const parentSub =
                          parts.length > 1 ? parts.slice(0, -1).join('/') : d.storage_name
                        return (
                          <div
                            key={`album-folder-${d.storage_id}-${d.dir_path}`}
                            className="group space-y-2 min-w-0"
                          >
                            <div
                              onClick={() =>
                                setFilter((f) => ({
                                  ...f,
                                  storage_id: d.storage_id,
                                  dir_path: d.dir_path,
                                }))
                              }
                              className="aspect-square rounded-lg bg-[#1C1C20] cursor-pointer overflow-hidden flex items-center justify-center relative"
                            >
                              {d.cover_media_id ? (
                                <img
                                  src={`/api/media/${d.cover_media_id}/thumb`}
                                  alt={folderTitle}
                                  className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-300"
                                />
                              ) : (
                                <Folder className="w-7 h-7 text-[#636366]" />
                              )}
                            </div>
                            <div className="px-0.5 min-w-0">
                              <div
                                className="font-medium text-[13px] text-[#F5F5F7] truncate"
                                title={d.dir_path || d.storage_name}
                              >
                                {folderTitle}
                              </div>
                              <div className="text-[11px] text-[#636366] truncate">{parentSub}</div>
                              <div className="text-[11px] text-[#636366] tabular-nums">
                                {d.item_count.toLocaleString()}항목
                                {d.raw_count > 0 ? ` · RAW ${d.raw_count}` : ''}
                                {d.video_count > 0 ? ` · 영상 ${d.video_count}` : ''}
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              ) : storages.length === 0 ? (
                <div className="max-w-md mx-auto mt-20 text-center space-y-3">
                  <HardDrive className="w-8 h-8 text-[#636366] mx-auto stroke-[1.5]" />
                  <h2 className="text-sm font-semibold text-[#F5F5F7]">
                    DAS 사진 경로를 먼저 연결해 주세요
                  </h2>
                  <button
                    onClick={() => setTab('settings')}
                    className="px-4 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium"
                  >
                    설정 열기
                  </button>
                </div>
              ) : items.length === 0 && loadingMedia ? (
                <div className="space-y-4">
                  <div
                    role="status"
                    className="flex items-center justify-center gap-2 py-4 text-xs text-[#AEAEB2]"
                  >
                    <Loader2 className="w-4 h-4 text-[#0A84FF] animate-spin" />
                    <span>
                      {(() => {
                        const currentAlb =
                          filter.album_id != null
                            ? albums.find((a) => a.id === filter.album_id)
                            : undefined
                        return currentAlb
                          ? `'${currentAlb.name}' 앨범 사진을 불러오는 중…`
                          : '사진을 불러오는 중…'
                      })()}
                    </span>
                  </div>
                  <div
                    className="grid gap-1.5"
                    style={{
                      gridTemplateColumns: `repeat(auto-fill, minmax(${tileSize}px, 1fr))`,
                    }}
                  >
                    {Array.from({ length: 12 }).map((_, i) => (
                      <div
                        key={i}
                        className="aspect-square rounded-[4px] bg-white/[0.04] animate-pulse"
                      />
                    ))}
                  </div>
                </div>
              ) : items.length === 0 && !loadingMedia ? (
                <div className="mt-20 text-center text-xs text-[#636366]">
                  조건에 맞는 항목이 없습니다.
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between text-[11px] text-[#636366] tabular-nums flex-wrap gap-2">
                    <span className="flex items-center flex-wrap gap-2">
                      <span>
                        {total.toLocaleString()}항목 중 {items.length.toLocaleString()}개 표시
                      </span>
                      {jumpTarget && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#0A84FF]/15 border border-[#0A84FF]/35 text-[#60A5FA] text-[11px] font-medium">
                          <Calendar className="w-3 h-3" />
                          {jumpTarget.label}부터 보는 중
                          <button
                            onClick={() => {
                              setJumpTarget(null)
                              setVisibleDateKey(null)
                              void loadMedia(true, null)
                              if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0 })
                            }}
                            className="ml-1 text-white/90 hover:text-white underline"
                          >
                            맨 위로
                          </button>
                        </span>
                      )}
                      {stackSimilar && stackState === 'pending' && (
                        <span role="status" className="ml-1 text-[#98989D]">비슷한 사진 정리 중…</span>
                      )}
                      {stackSimilar && stackState === 'ready' && (
                        <button disabled={selectedIds.size > 0 || loadingMedia}
                          className="ml-1 text-[#0A84FF] disabled:text-[#98989D]"
                          onClick={() => void loadMedia(true)}>사진 묶음 반영하기</button>
                      )}
                    </span>
                    {selectedIds.size > 0 && (
                      <button
                        onClick={() => setSelectedIds(new Set())}
                        className="text-[#0A84FF] hover:underline"
                      >
                        선택 해제 ({selectedIds.size})
                      </button>
                    )}
                  </div>

                  {!(semanticMode && effectiveFilter.q) && effectiveFilter.month == null && scrubberBuckets.length >= 2 && (
                    <TimelineDateScrubber
                      buckets={
                        effectiveFilter.year != null
                          ? scrubberBuckets.filter((b) => b.year === effectiveFilter.year)
                          : scrubberBuckets
                      }
                      activeDateKey={visibleDateKey ?? items[0]?.captured_at ?? null}
                      onJump={handleScrubberJump}
                    />
                  )}

                  {groupedItems.map((grp) => (
                    <section
                      key={grp.dateKey}
                      data-scrubber-date={grp.dateKey}
                      className="space-y-2 p-1 -m-1"
                      style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 280px' }}
                    >
                      <div className="flex items-center justify-between">
                        <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[#F5F5F7]">
                          {grp.dateKey}
                          <span className="text-xs font-normal text-[#636366] ml-2 tabular-nums">
                            {grp.items.length}
                          </span>
                        </h3>
                        <button
                          onClick={() => selectDateGroup(grp.items)}
                          className="text-[11px] text-[#636366] hover:text-[#F5F5F7] transition"
                        >
                          전체 선택
                        </button>
                      </div>

                      <div
                        className="grid gap-1.5"
                        style={{
                          gridTemplateColumns: `repeat(auto-fill, minmax(${tileSize}px, 1fr))`,
                        }}
                      >
                        {grp.items.map(({ item, idx }) => {
                          const selected = selectedIds.has(item.id)
                          return (
                            <div
                              key={item.id}
                              onClick={(e) => {
                                if (e.metaKey || e.ctrlKey || e.shiftKey || selectedIds.size > 0) {
                                  toggleSelect(idx, item.id, e)
                                } else {
                                  setDetailNavIds(null)
                                  setDetailId(item.id)
                                }
                              }}
                              className={`group relative aspect-square rounded-[4px] overflow-hidden bg-[#1C1C20] cursor-pointer transition ${
                                selected ? 'ring-2 ring-[#0A84FF] ring-offset-2 ring-offset-[#111113]' : ''
                              }`}
                            >
                              <img
                                src={item.thumb_url}
                                alt={item.filename}
                                loading="lazy"
                                decoding="async"
                                className={`w-full h-full ${
                                  tileFit === 'contain' ? 'object-contain bg-[#141417]' : 'object-cover'
                                } ${
                                  item.pick_flag === 'reject' ? 'opacity-40 grayscale-[50%]' : ''
                                } group-hover:scale-[1.02] transition duration-300 ease-out`}
                              />

                              <button
                                type="button"
                                aria-label={`${item.filename} 선택`}
                                onClick={(e) => toggleSelect(idx, item.id, e)}
                                className={`absolute top-2 left-2 w-5 h-5 rounded-full border flex items-center justify-center transition ${
                                  selected
                                    ? 'bg-[#0A84FF] border-[#0A84FF] text-white opacity-100'
                                    : 'bg-black/40 border-white/60 text-transparent opacity-0 group-hover:opacity-100'
                                }`}
                              >
                                <Check className="w-3 h-3 stroke-[2.5]" />
                              </button>

                              {/* Subtle Glass Corner Badges */}
                              <div className="absolute top-2 right-2 flex flex-col items-end gap-1">
                                {(item.stack_count ?? 0) > 1 && (
                                  <span className="inline-flex items-center gap-1 rounded-md bg-black/70 px-1.5 py-1 text-[11px] text-white"
                                    title="열어서 묶음 안의 사진 보기" aria-label={`사진 ${item.stack_count}장 묶음`}>
                                    <Layers size={13} /> {item.stack_count}장
                                  </span>
                                )}
                                {filter.album_id != null &&
                                  albums.find((a) => a.id === filter.album_id)?.cover_media_id === item.id && (
                                    <span
                                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#FFD60A]/90 text-[9.5px] font-semibold text-black shadow"
                                      title="이 앨범의 대표 사진(대시보드 베스트샷)으로 지정됨"
                                    >
                                      <Star className="w-2.5 h-2.5 fill-black" />
                                      대표
                                    </span>
                                  )}
                                {item.pair_group_id && tab !== 'raw' && (
                                  <span className="px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-medium text-white/95">
                                    RAW+JPG
                                  </span>
                                )}
                                {item.media_type === 'raw' && (
                                  <span className="px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-medium text-white/95">
                                    {item.ext.replace('.', '').toUpperCase()}
                                  </span>
                                )}
                                {item.media_type === 'video' && (
                                  <span className="px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-medium text-white inline-flex items-center gap-1">
                                    <Film className="w-2.5 h-2.5" />
                                    {formatDuration(item.duration_sec)}
                                  </span>
                                )}
                                {!item.is_online && (
                                  <span className="px-1.5 py-0.5 rounded bg-black/70 text-[9px] text-[#FF9F0A]">
                                    오프라인
                                  </span>
                                )}
                                {item.gps_source === 'ai_estimated' && item.place_display && (
                                  <span
                                    className="px-1.5 py-0.5 rounded bg-[#AF52DE]/90 text-[9.5px] font-medium text-white inline-flex items-center gap-0.5 shadow"
                                    title={`AI 추정 위치: ${item.place_display}${item.gps_confidence != null ? ` (${Math.round(item.gps_confidence * 100)}%)` : ''}`}
                                  >
                                    <Sparkles className="w-2.5 h-2.5" />
                                    AI 위치
                                  </span>
                                )}
                              </div>

                              {/* Persistent subtle favorite & Pick/Reject culling indicators */}
                              <div className="absolute bottom-2 left-2 flex items-center gap-1 group-hover:opacity-0 transition pointer-events-none">
                                {item.favorite === 1 && (
                                  <Heart className="w-3.5 h-3.5 fill-white text-white drop-shadow" />
                                )}
                                {item.pick_flag === 'pick' && (
                                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#30D158]/85 text-[9.5px] font-semibold text-black shadow">
                                    <Flag className="w-2.5 h-2.5 fill-black" />
                                    선별
                                  </span>
                                )}
                                {item.pick_flag === 'reject' && (
                                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#FF453A]/90 text-[9.5px] font-semibold text-white shadow">
                                    <X className="w-2.5 h-2.5 stroke-[2.5]" />
                                    제외
                                  </span>
                                )}
                              </div>

                              {/* Clean hover footer */}
                              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/25 to-transparent p-2 pt-6 opacity-0 group-hover:opacity-100 transition duration-200 flex items-end justify-between gap-1">
                                <div className="min-w-0">
                                  <div className="text-[11px] text-white truncate flex items-center gap-1">
                                    {item.gps_source === 'ai_estimated' && item.place_display && (
                                      <span className="px-1 py-0.2 rounded bg-[#AF52DE]/85 text-[9px] font-medium shrink-0">
                                        AI
                                      </span>
                                    )}
                                    <span className="truncate">
                                      {item.place_admin2 || item.place_admin1 || item.filename}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1.5 text-[10px] text-white/75">
                                    {item.rating > 0 && <span>★{item.rating}</span>}
                                    {item.pick_flag === 'pick' && (
                                      <span className="text-[#30D158] font-semibold">선별</span>
                                    )}
                                    {item.pick_flag === 'reject' && (
                                      <span className="text-[#FF6961] font-semibold">제외</span>
                                    )}
                                    {Boolean(item.exclude_from_cover) && (
                                      <span className="text-[#FF9F0A] font-semibold">대표제외</span>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  {filter.album_id != null && (() => {
                                    const currentAlb = albums.find((a) => a.id === filter.album_id)
                                    const isPinnedCover = currentAlb?.cover_media_id === item.id
                                    const isExcludedCover = Boolean(item.exclude_from_cover)
                                    return (
                                      <>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            void handleSetAlbumCover(
                                              filter.album_id!,
                                              isPinnedCover ? null : item.id,
                                            )
                                          }}
                                          aria-label={
                                            isPinnedCover
                                              ? `${item.filename} 앨범 대표 사진 해제`
                                              : `${item.filename} 앨범 대표 사진 지정`
                                          }
                                          className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium transition ${
                                            isPinnedCover
                                              ? 'bg-[#FFD60A] hover:bg-[#FFE047] text-black'
                                              : 'bg-black/65 hover:bg-[#FFD60A]/90 text-white hover:text-black'
                                          }`}
                                          title={
                                            isPinnedCover
                                              ? '클릭하여 대표 사진 지정 해제 (자동 베스트샷으로 복원)'
                                              : '이 사진을 앨범 대표 사진(대시보드 베스트샷)으로 지정'
                                          }
                                        >
                                          <Star className={`w-2.5 h-2.5 ${isPinnedCover ? 'fill-black' : ''}`} />
                                          대표
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            void handleToggleExcludeFromCover(item.id, isExcludedCover)
                                          }}
                                          aria-label={
                                            isExcludedCover
                                              ? `${item.filename} 대표사진 제외 해제`
                                              : `${item.filename} 대표사진 제외`
                                          }
                                          className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium transition ${
                                            isExcludedCover
                                              ? 'bg-[#FF9F0A] hover:bg-[#FFB340] text-black'
                                              : 'bg-black/65 hover:bg-[#FF9F0A]/90 text-white hover:text-black'
                                          }`}
                                          title={
                                            isExcludedCover
                                              ? '대표사진 제외됨 — 클릭하여 해제'
                                              : '이 사진을 대시보드·앨범 대표사진으로 사용하지 않기'
                                          }
                                        >
                                          <EyeOff className="w-2.5 h-2.5" />
                                        </button>
                                      </>
                                    )
                                  })()}
                                  {filter.album_id != null && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        const aid = filter.album_id!
                                        api
                                          .batchMedia({
                                            media_ids: [item.id],
                                            remove_album_id: aid,
                                          })
                                          .then(async () => {
                                            notify('이 앨범에서 사진을 뺐습니다. (원본 유지)')
                                            await loadMedia(true)
                                            void refreshAlbumsMeta()
                                          })
                                          .catch((err) => notify(err.message))
                                      }}
                                      className="p-1 rounded bg-black/55 hover:bg-[#FF453A] text-white transition"
                                      title="이 앨범에서 빼기 (원본 유지)"
                                      aria-label="이 앨범에서 빼기"
                                    >
                                      <X className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {isLocalClient && item.is_online && (
                                    <button
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        api
                                          .revealInFinder({ media_id: item.id, mode: 'reveal' })
                                          .then(() => notify('Finder에서 파일을 열었습니다.'))
                                          .catch((err) => notify(err.message))
                                      }}
                                      className="p-1 rounded bg-black/55 hover:bg-black/85 text-white transition"
                                      title="Finder에서 파일 보기"
                                    >
                                      <FolderOpen className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  ))}

                  {hasMore && (
                    <div ref={loadMoreSentinelRef} className="pt-4 pb-8 text-center">
                      <button
                        disabled={loadingMedia}
                        onClick={() => loadMedia(false, nextCursor)}
                        className="inline-flex items-center gap-2 px-5 py-2 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] text-xs text-[#98989D] hover:text-[#F5F5F7] font-medium transition"
                      >
                        {loadingMedia && <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0A84FF]" />}
                        {loadingMedia ? '자동으로 더 불러오는 중...' : '스크롤하면 자동으로 불러옵니다 (더 불러오기)'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}

        {tab === 'people' && (
          <PeopleAIView
            key={settings?.catalog_epoch}
            snapshot={peopleSnapshot}
            aiStatus={aiStatus}
            aiReadiness={aiReadiness}
            petEnabled={Boolean(settings?.runtime.pet_detect_cat || settings?.runtime.pet_detect_dog)}
            storages={storages}
            onRefreshAI={loadMetaState}
            onOpenInstallProgress={() => setShowAIInstallModal(true)}
            onOpenSettings={() => setTab('settings')}
            onJumpToPerson={(nextFilter, personName) => {
              setActivePersonName(personName ?? null)
              setFilter(nextFilter)
              setSemanticMode(false)
              setTab('timeline')
            }}
            onOpenPhoto={(mid, poolIds) => {
              setDetailNavIds(poolIds && poolIds.length > 0 ? poolIds : [mid])
              setDetailId(mid)
            }}
            onNotify={notify}
          />
        )}

        {/* Directories View */}
        {tab === 'directories' && (() => {
          const dirNeedle = dirSearch.trim().normalize('NFC').toLowerCase()
          const visibleDirs = dirNeedle
            ? directories.filter((d) => {
                const hay = `${d.storage_name} ${d.dir_path}`.normalize('NFC').toLowerCase()
                return dirNeedle.split(/\s+/).every((tok) => hay.includes(tok))
              })
            : directories
          return (
          <div className="max-w-5xl mx-auto w-full px-7 py-6 space-y-5">
            <header className="flex flex-wrap items-end justify-between gap-3 pb-2 border-b border-white/[0.07]">
              <div>
                <h1 className="text-[22px] font-semibold tracking-[-0.02em]">폴더</h1>
                <p className="text-xs text-[#98989D] mt-1">
                  DAS 원본 디렉토리 구조 그대로 탐색하고 Finder에서 바로 열 수 있습니다.
                </p>
              </div>
              <div className="relative w-64">
                <Search className="w-3.5 h-3.5 text-[#636366] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  value={dirSearch}
                  onChange={(e) => setDirSearch(e.target.value)}
                  placeholder="폴더명 부분 검색 (예: 오키나와, 스냅)"
                  className="w-full rounded-lg bg-white/[0.06] border border-white/[0.08] pl-8 pr-7 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                />
                {dirSearch && (
                  <button
                    type="button"
                    onClick={() => setDirSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[#636366] hover:text-white"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </header>
            {visibleDirs.length === 0 ? (
              <div className="text-xs text-[#636366] py-10">
                {directories.length === 0
                  ? '인덱싱된 폴더가 없습니다.'
                  : `'${dirSearch}'을(를) 포함하는 폴더가 없습니다.`}
              </div>
            ) : (
              <FolderTreeView
                directories={visibleDirs}
                allDirectories={directories}
                isLocalClient={isLocalClient}
                albums={albums}
                clearSelectionKey={folderSelectionClearKey}
                picked={folderPicked}
                onPickedChange={setFolderPicked}
                collapsedKeys={folderCollapsedKeys}
                onCollapsedKeysChange={setFolderCollapsedKeys}
                quickTargetAlbumId={quickTargetAlbumId}
                onQuickTargetAlbumChange={(id) => {
                  setQuickTargetAlbumId(id)
                  if (id) setLastAppendAlbumId(id)
                }}
                quickAppending={quickAppendingFolders}
                onQuickAppendFolders={handleQuickAppendFolders}
                onOpenCreateAlbum={() => {
                  setModalAlbumName('')
                  setModalAlbumDesc('')
                  setAlbumFormError(null)
                  setShowCreateAlbumModal(true)
                }}
                onLink={folders => openSaveToAlbumModal('filter', {
                  folders, filter: { stack_pairs: false },
                  name: folders[0].dir_path.split('/').pop() || storages.find(s => s.id === folders[0].storage_id)?.name || '',
                })}
                onSelectFolder={(storageId, dirPath) => {
                  folderScrollTopRef.current = window.scrollY || 0
                  setSearchInput('')
                  setSemanticMode(false)
                  setFilter({
                    storage_id: storageId,
                    dir_path: dirPath,
                    stack_pairs: true,
                  })
                  setTab('timeline')
                }}
                onRevealFinder={(storageId, dirPath) => openCurrentFolderInFinder(storageId, dirPath)}
              />
            )}
          </div>
          )
        })()}

        {/* Explore View */}
        {tab === 'explore' && (
          <div className="max-w-5xl mx-auto w-full px-7 py-6 space-y-6">
            <header className="pb-2 border-b border-white/[0.07] flex items-center justify-between gap-3">
              <h1 className="text-[22px] font-semibold tracking-[-0.02em]">태그 · 장소 · 카메라 · 렌즈</h1>
              <button
                type="button"
                onClick={() => setTab('places')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 border border-[#0A84FF]/35 text-xs font-medium text-[#64B5FF] transition cursor-pointer"
              >
                <MapPin className="w-3.5 h-3.5" />
                지도에서 보기
              </button>
            </header>

            <section className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-[#98989D]">장소 (나라 · 시/구)</h2>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setFilter({ gps_source: 'inferred_folder', stack_pairs: true })
                      setTab('timeline')
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#30D158]/15 hover:bg-[#30D158]/25 border border-[#30D158]/30 text-[11px] text-[#30D158] font-medium transition"
                  >
                    <FolderOpen className="w-3 h-3" />
                    폴더 추정 위치만 보기
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFilter({ gps_source: 'ai_estimated', stack_pairs: true })
                      setTab('timeline')
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#AF52DE]/15 hover:bg-[#AF52DE]/25 border border-[#AF52DE]/30 text-[11px] text-[#DA8FFF] font-medium transition"
                  >
                    <Sparkles className="w-3 h-3" />
                    AI 추정 위치만 보기
                    {(aiStatus.geo_estimated_count ?? 0) > 0 && (
                      <span className="tabular-nums opacity-85">
                        ({(aiStatus.geo_estimated_count ?? 0).toLocaleString()})
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFilter({ gps_source: 'none', stack_pairs: true })
                      setTab('timeline')
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.11] text-[11px] text-[#98989D] hover:text-white transition"
                  >
                    GPS 없는 사진
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {facets?.places.map((p) => {
                  const parts = [p.country, p.admin1, p.admin2].filter((v): v is string =>
                    Boolean(v && v.trim()),
                  )
                  const label = parts
                    .filter((v, idx) => idx === 0 || v !== parts[idx - 1])
                    .join(' · ')
                  return (
                    <button
                      key={`${p.country}-${p.admin1 || ''}-${p.admin2 || ''}`}
                      onClick={() => {
                        setFilter({
                          place_country: p.country,
                          place_admin1: p.admin1 || undefined,
                          place_admin2: p.admin2 || undefined,
                          stack_pairs: true,
                        })
                        setTab('timeline')
                      }}
                      className="px-3 py-1.5 rounded-lg bg-[#1B1B1F] hover:bg-white/[0.1] border border-white/[0.07] text-xs text-[#F5F5F7] transition"
                    >
                      {label} <span className="text-[#636366] ml-1 tabular-nums">{p.count}</span>
                    </button>
                  )
                })}
                {(!facets || facets.places.length === 0) && (
                  <span className="text-xs text-[#636366]">장소 정보가 없습니다.</span>
                )}
              </div>
            </section>

            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold text-[#98989D]">연도 · 월별</h2>
                <span className="text-[11px] text-[#636366]">연도를 누르면 월별 목록이 펼쳐집니다</span>
              </div>
              {yearTree.length === 0 && (!facets || facets.years.length === 0) ? (
                <span className="text-xs text-[#636366]">날짜 정보가 없습니다.</span>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {(yearTree.length > 0
                      ? yearTree
                      : (facets?.years ?? []).map((y) => ({
                          year: y.year,
                          total: y.count,
                          months: [] as Array<{ month: number; count: number }>,
                        }))
                    ).map((y) => {
                      const isExpanded = expandedExploreYear === y.year
                      return (
                        <div
                          key={y.year}
                          className={`inline-flex items-center rounded-lg border transition overflow-hidden ${
                            isExpanded
                              ? 'bg-[#0A84FF]/15 border-[#0A84FF]/40 text-white'
                              : 'bg-[#1B1B1F] border-white/[0.07] text-[#F5F5F7]'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (y.months.length > 0) {
                                setExpandedExploreYear(isExpanded ? null : y.year)
                              } else {
                                setFilter({ year: y.year, stack_pairs: true })
                                setTab('timeline')
                              }
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 hover:bg-white/[0.08] text-xs tabular-nums transition"
                          >
                            {y.months.length > 0 &&
                              (isExpanded ? (
                                <ChevronDown className="w-3 h-3 text-[#409CFF]" />
                              ) : (
                                <ChevronRight className="w-3 h-3 text-[#636366]" />
                              ))}
                            <span>{y.year}년</span>
                            <span className="text-[#636366]">{y.total.toLocaleString()}</span>
                          </button>
                        </div>
                      )
                    })}
                  </div>

                  {expandedExploreYear != null && (() => {
                    const activeYear = yearTree.find((y) => y.year === expandedExploreYear)
                    if (!activeYear) return null
                    return (
                      <div className="rounded-xl border border-white/[0.08] bg-[#161619] p-3.5 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-[#F5F5F7] tabular-nums">
                            {activeYear.year}년 월별 분류
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setFilter({ year: activeYear.year, stack_pairs: true })
                              setTab('timeline')
                            }}
                            className="px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-[11px] text-white font-medium transition"
                          >
                            {activeYear.year}년 전체 보기 ({activeYear.total.toLocaleString()})
                          </button>
                        </div>
                        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-1.5">
                          {activeYear.months
                            .slice()
                            .sort((a, b) => a.month - b.month)
                            .map((m) => (
                              <button
                                key={`${activeYear.year}-${m.month}`}
                                type="button"
                                onClick={() => {
                                  setFilter({
                                    year: activeYear.year,
                                    month: m.month,
                                    stack_pairs: true,
                                  })
                                  setTab('timeline')
                                }}
                                className="flex items-center justify-between px-3 py-2 rounded-lg bg-[#1B1B1F] hover:bg-[#0A84FF]/20 border border-white/[0.07] hover:border-[#0A84FF]/40 text-xs text-[#F5F5F7] tabular-nums transition"
                              >
                                <span className="font-medium">{m.month}월</span>
                                <span className="text-[11px] text-[#98989D]">
                                  {m.count.toLocaleString()}
                                </span>
                              </button>
                            ))}
                        </div>
                      </div>
                    )
                  })()}
                </div>
              )}
            </section>

            <section className="space-y-2.5">
              <h2 className="text-xs font-semibold text-[#98989D]">카메라</h2>
              <div className="flex flex-wrap gap-1.5">
                {facets?.cameras.map((c) => (
                  <button
                    key={c.camera_model}
                    onClick={() => {
                      setFilter({ camera_model: c.camera_model, stack_pairs: true })
                      setTab('timeline')
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#1B1B1F] hover:bg-white/[0.1] border border-white/[0.07] text-xs text-[#F5F5F7] transition"
                  >
                    {c.camera_model} <span className="text-[#636366] ml-1 tabular-nums">{c.count}</span>
                  </button>
                ))}
              </div>
            </section>

            <section className="space-y-2.5">
              <h2 className="text-xs font-semibold text-[#98989D]">렌즈</h2>
              <div className="flex flex-wrap gap-1.5">
                {(facets?.lenses ?? []).map((l) => (
                  <button
                    key={l.lens_model}
                    onClick={() => {
                      setFilter({ lens_model: l.lens_model, stack_pairs: true })
                      setTab('timeline')
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#1B1B1F] hover:bg-white/[0.1] border border-[#BF5AF2]/25 text-xs text-[#F5F5F7] transition"
                  >
                    {l.lens_model} <span className="text-[#636366] ml-1 tabular-nums">{l.count}</span>
                  </button>
                ))}
                {(!facets?.lenses || facets.lenses.length === 0) && (
                  <span className="text-xs text-[#636366]">렌즈 정보가 없습니다.</span>
                )}
              </div>
            </section>

            {facets && facets.tags.some((t) => t.category === 'folder') && (
              <section className="space-y-2.5">
                <h2 className="text-xs font-semibold text-[#98989D]">폴더 자동 태그</h2>
                <div className="flex flex-wrap gap-1.5">
                  {facets.tags
                    .filter((t) => t.category === 'folder')
                    .map((t) => (
                      <button
                        key={`folder-${t.id}`}
                        onClick={() => {
                          setFilter({ tag_ids: [t.id], stack_pairs: true })
                          setTab('timeline')
                        }}
                        className="px-3 py-1.5 rounded-lg bg-[#30D158]/15 hover:bg-[#30D158]/25 border border-[#30D158]/25 text-xs text-[#30D158] font-medium transition"
                      >
                        #{t.name} <span className="opacity-70 ml-1 tabular-nums">{t.count}</span>
                      </button>
                    ))}
                </div>
              </section>
            )}

            <section className="space-y-2.5">
              <h2 className="text-xs font-semibold text-[#98989D]">모든 태그</h2>
              <div className="flex flex-wrap gap-1.5">
                {facets?.tags.map((t) => (
                  <button
                    key={t.id}
                    onClick={() => {
                      setFilter({ tag_ids: [t.id], stack_pairs: true })
                      setTab('timeline')
                    }}
                    className={`px-2.5 py-1 rounded-md text-xs transition ${
                      t.category === 'user'
                        ? 'bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 text-[#64B5FF]'
                        : t.category === 'folder'
                          ? 'bg-[#30D158]/15 hover:bg-[#30D158]/25 text-[#30D158]'
                          : 'bg-[#1B1B1F] hover:bg-white/[0.1] border border-white/[0.07] text-[#E5E5EA]'
                    }`}
                  >
                    #{t.name} <span className="text-[#636366] ml-0.5 tabular-nums">{t.count}</span>
                  </button>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* Albums & Smart Categories */}
        {tab === 'albums' && (
          <div className="max-w-5xl mx-auto w-full px-7 py-6 space-y-8">
            <section className="space-y-4">
              <header className="flex flex-wrap items-center justify-between gap-3 pb-2 border-b border-white/[0.07]">
                <h1 className="text-[22px] font-semibold tracking-[-0.02em]">앨범</h1>
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.06] border border-white/[0.07] px-2 py-1"
                    title={`앨범 카드 크기 ${albumTileSize}px`}
                  >
                    <button
                      type="button"
                      onClick={() => setAlbumTileSize((s) => Math.max(140, s - 20))}
                      disabled={albumTileSize <= 140}
                      aria-label="앨범 작게"
                      className="p-0.5 rounded hover:bg-white/[0.1] text-[#98989D] hover:text-white disabled:opacity-35 transition"
                    >
                      <Minus className="w-3 h-3" />
                    </button>
                    <input
                      type="range"
                      min={140}
                      max={340}
                      step={20}
                      value={albumTileSize}
                      onChange={(e) => setAlbumTileSize(Number(e.target.value))}
                      aria-label="앨범 크기 조절"
                      className="w-20 accent-[#0A84FF] cursor-pointer h-1"
                    />
                    <button
                      type="button"
                      onClick={() => setAlbumTileSize((s) => Math.min(340, s + 20))}
                      disabled={albumTileSize >= 340}
                      aria-label="앨범 크게"
                      className="p-0.5 rounded hover:bg-white/[0.1] text-[#98989D] hover:text-white disabled:opacity-35 transition"
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                  </div>
                  <input
                    value={newAlbumName}
                    onChange={(e) => setNewAlbumName(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return
                      if (e.key === 'Enter' && newAlbumName.trim()) {
                        handleCreateAlbum(newAlbumName)
                      }
                    }}
                    placeholder="새 앨범 이름"
                    className="rounded-lg bg-white/[0.06] border border-white/[0.08] px-3 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                  />
                  <button
                    type="button"
                    disabled={creatingAlbum}
                    onClick={() => {
                      if (newAlbumName.trim()) {
                        handleCreateAlbum(newAlbumName)
                      } else {
                        setModalAlbumName('')
                        setModalAlbumDesc('')
                        setAlbumFormError(null)
                        setShowCreateAlbumModal(true)
                      }
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1 transition"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    생성
                  </button>
                </div>
              </header>

              {albums.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-[#8E8E93] tabular-nums">총 {albums.length.toLocaleString()}개 앨범</span>
                  <div
                    role="group"
                    aria-label="앨범 정렬"
                    className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-[#111113] border border-white/[0.08] p-0.5"
                  >
                    {(
                      [
                        ['updated', '최근 수정순'],
                        ['captured', '최근 촬영일순'],
                        ['name', '이름순 (ㄱㄴㄷ)'],
                        ['count', '사진 많은 순'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={albumSort === key}
                        onClick={() => changeAlbumSort(key)}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
                          albumSort === key
                            ? 'bg-[#0A84FF] text-white'
                            : 'text-[#98989D] hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {albums.length === 0 ? (
                <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] px-6 py-10 text-center space-y-3">
                  <Layers className="w-7 h-7 text-[#636366] mx-auto stroke-[1.5]" />
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-[#F5F5F7]">아직 만든 앨범이 없습니다</div>
                    <p className="text-xs text-[#98989D]">
                      여행·가족·베스트컷 앨범을 만들고 원하는 사진들을 모아보세요.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setModalAlbumName('')
                      setModalAlbumDesc('')
                      setAlbumFormError(null)
                      setShowCreateAlbumModal(true)
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium transition"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    새 앨범 만들기
                  </button>
                </div>
              ) : (
              <div
                className="grid gap-4"
                style={{
                  gridTemplateColumns: `repeat(auto-fill, minmax(${albumTileSize}px, 1fr))`,
                }}
              >
                {displayedAlbums.map((a) => (
                  <div key={a.id} className="group space-y-2 min-w-0">
                    <div
                      onClick={() => {
                        albumScrollTopRef.current = window.scrollY || 0
                        setAlbumInnerView('all')
                        setRenamingAlbumId(null)
                        setFilter({ album_id: a.id, stack_pairs: true })
                        setTab('timeline')
                      }}
                      className="aspect-square rounded-lg bg-[#1C1C20] cursor-pointer overflow-hidden flex items-center justify-center"
                    >
                      {a.effective_cover_id ? (
                        <img
                          src={`/api/media/${a.effective_cover_id}/thumb`}
                          alt={a.name}
                          className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-300"
                        />
                      ) : (
                        <ImageIcon className="w-7 h-7 text-[#636366]" />
                      )}
                    </div>
                    <div className="flex items-start justify-between gap-2 px-0.5">
                      <div className="min-w-0 flex-1">
                        {renamingAlbumId === a.id ? (
                          <div className="flex items-center gap-1">
                            <input
                              autoFocus
                              aria-label={`${a.name} 새 이름`}
                              value={renamingAlbumName}
                              onChange={(e) => setRenamingAlbumName(e.target.value)}
                              disabled={savingAlbumRename}
                              onKeyDown={(e) => {
                                if (isImeComposing(e)) return
                                if (e.key === 'Enter') void handleSaveAlbumRename(a.id)
                                else if (e.key === 'Escape') setRenamingAlbumId(null)
                              }}
                              className="min-w-0 flex-1 rounded bg-[#111113] border border-[#0A84FF] px-1.5 py-0.5 text-xs text-[#F5F5F7]"
                            />
                            <button
                              type="button"
                              disabled={savingAlbumRename || !renamingAlbumName.trim()}
                              onClick={() => void handleSaveAlbumRename(a.id)}
                              aria-label="앨범 이름 저장"
                              className="p-1 rounded bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white shrink-0"
                            >
                              <Check className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingAlbumId(null)}
                              aria-label="앨범 이름 변경 취소"
                              className="p-1 rounded bg-white/[0.08] hover:bg-white/[0.15] text-[#AEAEB2] shrink-0"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ) : (
                          <div
                            onClick={() => {
                              albumScrollTopRef.current = window.scrollY || 0
                              setAlbumInnerView('all')
                              setRenamingAlbumId(null)
                              setFilter({ album_id: a.id, stack_pairs: true })
                              setTab('timeline')
                            }}
                            className="font-medium text-[13px] text-[#F5F5F7] hover:text-[#0A84FF] truncate cursor-pointer"
                          >
                            {a.name}
                          </div>
                        )}
                        <div className="text-[11px] text-[#636366] tabular-nums">
                          {a.item_count.toLocaleString()}항목
                          {a.latest_captured_at && a.latest_captured_at.length >= 7
                            ? ` · ${a.latest_captured_at.slice(0, 7)}`
                            : ''}
                        </div>
                        {!!a.rules?.length && (
                          <details className="mt-1 text-[11px] text-[#64B5FF]">
                            <summary className="cursor-pointer">자동 추가 · {a.rules.length}개 조건</summary>
                            {a.rules.map(rule => (
                              <div key={rule.id} className="mt-2 break-all text-[#AEAEB2]">
                                {describeFilterChips(rule.filter).map(c => c.label).join(' · ') || '필터'}
                                {rule.recursive && ' (하위 포함)'}
                                <button
                                  type="button"
                                  className="ml-1.5 text-[#64B5FF] hover:underline"
                                  onClick={() => {
                                    setEditRuleError(null)
                                    setEditingAlbumRule({
                                      albumId: a.id,
                                      albumName: a.name,
                                      ruleId: rule.id,
                                      filter: { ...rule.filter },
                                      recursive: Boolean(rule.recursive),
                                    })
                                  }}
                                >
                                  수정
                                </button>
                                <button className="ml-1.5 text-[#FF6961] hover:underline" onClick={async () => {
                                  const ok = await confirmAction({
                                    title: '자동 추가 중단',
                                    message: '이 조건의 자동 추가를 중단할까요?\n기존 사진은 유지됩니다.',
                                    confirmLabel: '연동 해제',
                                    destructive: true,
                                  })
                                  if (!ok) return
                                  try { await api.unlinkAlbum(a.id, rule.id); void refreshAlbumsMeta() }
                                  catch { notify('연동을 해제하지 못했습니다.') }
                                }}>연동 해제</button>
                              </div>
                            ))}
                          </details>
                        )}
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingAlbumId(a.id)
                            setRenamingAlbumName(a.name)
                          }}
                          aria-label={`${a.name} 이름 변경`}
                          title="앨범 이름 변경"
                          className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-[#64B5FF] transition"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const ok = await confirmAction({
                              title: '앨범 삭제',
                              message: `'${a.name}' 앨범을 삭제할까요?\n사진 파일은 유지됩니다.`,
                              confirmLabel: '삭제',
                              destructive: true,
                            })
                            if (!ok) return
                            await api.deleteAlbum(a.id)
                            void refreshAlbumsMeta()
                          }}
                          aria-label={`${a.name} 삭제`}
                          title="앨범 삭제"
                          className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-[#FF453A] transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              )}
            </section>

            <section className="space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <h2 className="text-[15px] font-semibold text-[#F5F5F7] inline-flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-[#BF5AF2]" />
                  스마트 카테고리 (자동 필터)
                </h2>
                <span className="text-[11px] text-[#636366]">
                  필터 조건이 저장되어 새 사진이 추가돼도 자동으로 모입니다
                </span>
              </div>
              {smartCategories.length === 0 ? (
                <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] px-5 py-6 text-xs text-[#98989D]">
                  모든 사진에서 연도·장소·카메라·즐겨찾기 등 필터를 조합한 뒤 상단의{' '}
                  <span className="text-[#DA8FFF] font-medium">「스마트 필터 저장」</span>을 누르면
                  여기에 조건과 함께 추가됩니다.
                </div>
              ) : (
                <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.07] bg-[#1B1B1F] overflow-hidden">
                  {smartCategories.map((sc) => {
                    const chips = describeFilterChips(sc.filter)
                    return (
                      <div
                        key={sc.id}
                        className="px-4 py-3.5 flex items-start justify-between gap-3 hover:bg-white/[0.03] transition"
                      >
                        {!sc.filter.album_id && <button className="order-1 text-xs text-[#64B5FF]"
                          onClick={() => openSaveToAlbumModal('filter', { filter: sc.filter, name: sc.name })}>
                          앨범 연동
                        </button>}
                        <button
                          onClick={() => {
                            setFilter({ stack_pairs: true, ...sc.filter })
                            setTab('timeline')
                          }}
                          className="text-left min-w-0 flex-1 space-y-1.5"
                        >
                          <div className="font-medium text-[13px] text-[#F5F5F7] truncate">
                            {sc.name}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {chips.length > 0 ? (
                              chips.map((c, idx) => (
                                <span
                                  key={`${sc.id}-${idx}-${c.label}`}
                                  className={`px-2 py-0.5 rounded-md text-[10.5px] font-medium ${c.className}`}
                                >
                                  {c.label}
                                </span>
                              ))
                            ) : (
                              <span className="px-2 py-0.5 rounded-md bg-white/[0.06] text-[10.5px] text-[#98989D]">
                                전체 사진
                              </span>
                            )}
                          </div>
                        </button>
                        <button
                          onClick={async () => {
                            await api.deleteSmartCategory(sc.id)
                            void refreshAlbumsMeta()
                          }}
                          className="p-1.5 rounded hover:bg-white/[0.08] text-[#636366] hover:text-[#FF453A] shrink-0"
                          title="스마트 카테고리 삭제"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'audit' && (
          <AuditView
            isLocalClient={isLocalClient}
            onNotify={notify}
            onRefreshGlobal={loadMetaState}
          />
        )}

        {tab === 'shares' && (
          <PublicSharesView
            isLocalClient={isLocalClient}
            onOpenSettings={() => setTab('settings')}
            onNotify={notify}
          />
        )}

        {tab === 'settings' && (
          <SettingsView
            settings={settings}
            storages={storages}
            onReloadAll={() => { peopleSnapshot.current = undefined; void loadMetaState() }}
            onOpenInstallProgress={() => setShowAIInstallModal(true)}
            onNotify={notify}
          />
        )}
        </Suspense>
        </LazyErrorBoundary>
      </main>

      {/* macOS Frosted Floating Batch Bar */}
      {selectedIds.size > 0 && (tab === 'timeline' || tab === 'raw') && (
        <div className="fixed bottom-12 left-1/2 -translate-x-1/2 z-30 rounded-xl border border-white/[0.12] bg-[#1C1C20]/95 backdrop-blur-xl shadow-2xl px-3.5 py-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-[#F5F5F7] tabular-nums">{selectedIds.size}개 선택</span>
          <div className="h-3.5 w-px bg-white/[0.1]" />

          <button
            onClick={() => runBatch({ favorite: true })}
            className="px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[#E5E5EA] inline-flex items-center gap-1"
          >
            <Heart className="w-3 h-3 text-[#FF453A]" />
            즐겨찾기
          </button>
          <button
            onClick={() => runBatch({ pick_flag: 'pick' })}
            className="px-2 py-1 rounded-md bg-[#30D158]/15 hover:bg-[#30D158]/25 text-[#30D158] inline-flex items-center gap-1"
            title="잘 나온 A컷으로 선별(Pick) 표시"
          >
            <Flag className="w-3 h-3" />
            선별
          </button>
          <button
            onClick={() => runBatch({ pick_flag: 'reject' })}
            className="px-2 py-1 rounded-md bg-[#FF453A]/15 hover:bg-[#FF453A]/25 text-[#FF6961] inline-flex items-center gap-1"
            title="제외(Reject) 표시 — 사진이 반투명 처리되며 원본 파일은 삭제되지 않습니다"
          >
            <X className="w-3 h-3" />
            제외
          </button>
          <button
            onClick={() => runBatch({ pick_flag: 'none' })}
            className="px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[#98989D] hover:text-white"
            title="선별/제외 표시 해제"
          >
            표시 해제
          </button>
          <button
            type="button"
            onClick={() => runBatch({ exclude_from_cover: true })}
            className="px-2 py-1 rounded-md bg-[#FF9F0A]/15 hover:bg-[#FF9F0A]/25 text-[#FF9F0A] inline-flex items-center gap-1"
            title="선택한 사진을 대시보드·앨범 대표사진 자동 선정에서 제외합니다 (사진은 그대로 유지)"
          >
            <EyeOff className="w-3 h-3" />
            대표 제외
          </button>

          <div className="flex items-center gap-0.5">
            {[1, 2, 3, 4, 5].map((n) => (
              <button
                key={n}
                onClick={() => runBatch({ rating: n })}
                className="p-0.5 text-[#FFD60A] hover:scale-110 transition"
                title={`별점 ${n}`}
              >
                <Star className="w-3 h-3 fill-[#FFD60A]" />
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            <input
              value={batchTagInput}
              onChange={(e) => setBatchTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return
                if (e.key === 'Enter' && batchTagInput.trim()) {
                  runBatch({ add_tags: [batchTagInput.trim()] })
                  setBatchTagInput('')
                }
              }}
              placeholder="일괄 태그"
              className="w-24 rounded-md bg-[#111113] border border-white/[0.1] px-2 py-1 text-xs"
            />
            <button
              onClick={() => {
                if (!batchTagInput.trim()) return
                runBatch({ add_tags: [batchTagInput.trim()] })
                setBatchTagInput('')
              }}
              className="px-2 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-white"
            >
              추가
            </button>
          </div>

          {filter.album_id != null && (
            <button
              type="button"
              onClick={async () => {
                const aid = filter.album_id!
                await runBatch({ remove_album_id: aid })
                setSelectedIds(new Set())
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#FF453A]/20 hover:bg-[#FF453A]/30 border border-[#FF453A]/40 text-[#FF6961] font-medium transition"
              title="선택한 사진을 현재 앨범에서만 제외합니다 (원본 파일 유지)"
            >
              <Trash2 className="w-3 h-3" />
              이 앨범에서 빼기
            </button>
          )}

          <button
            type="button"
            onClick={() => openSaveToAlbumModal('selection')}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#0A84FF]/20 hover:bg-[#0A84FF]/30 border border-[#0A84FF]/35 text-[#64B5FF] font-medium transition"
            title={`선택한 ${selectedIds.size.toLocaleString()}장만 앨범에 담습니다.`}
          >
            <Layers className="w-3 h-3" />
            선택 {selectedIds.size.toLocaleString()}장 앨범에 저장
          </button>

          {isLocalClient && (
            <button
              type="button"
              onClick={() =>
                setPublicShareTarget({
                  mediaIds: Array.from(selectedIds),
                  sourceLabel: `선택한 ${selectedIds.size}장`,
                })
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#64D2FF]/15 hover:bg-[#64D2FF]/25 border border-[#64D2FF]/35 text-[#64D2FF] font-medium transition"
              title="선택한 사진을 만료 웹 링크로 외부 공유합니다"
            >
              <Link2 className="w-3 h-3" />
              링크 공유
            </button>
          )}

          <button
            onClick={() => setSelectedIds(new Set())}
            className="p-1 text-[#98989D] hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <AddStorageModal
        open={showAddStorageModal}
        onClose={() => setShowAddStorageModal(false)}
        onAdded={loadMetaState}
        onNotify={notify}
      />

      {showSmartFilterModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-label="스마트 카테고리 저장"
            className="w-full max-w-md rounded-2xl border border-white/[0.11] bg-[#1B1B1F] shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-[#F5F5F7] inline-flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-[#BF5AF2]" />
                  스마트 카테고리 저장
                </h2>
                <p className="text-[11px] text-[#98989D] mt-0.5">
                  현재 필터 조건을 저장하면 앞으로 추가되는 사진도 자동으로 모입니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSmartFilterModal(false)}
                className="p-1.5 rounded-lg hover:bg-white/[0.08] text-[#98989D] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs overflow-y-auto flex-1 min-h-0">
              <div className="space-y-1.5">
                <label className="text-[#98989D] font-medium block">저장될 필터 조건</label>
                <div className="flex flex-wrap gap-1.5 rounded-lg bg-[#141417] border border-white/[0.07] p-2.5">
                  {describeFilterChips(effectiveFilter).map((c, idx) => (
                    <span
                      key={`${idx}-${c.label}`}
                      className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${c.className}`}
                    >
                      {c.label}
                    </span>
                  ))}
                </div>
              </div>
              <div className="space-y-1.5">
                <label className="text-[#98989D] font-medium block">스마트 카테고리 이름</label>
                <input
                  autoFocus
                  value={smartFilterName}
                  onChange={(e) => {
                    setSmartFilterName(e.target.value)
                    if (smartFilterError) setSmartFilterError(null)
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (e.key === 'Enter') handleConfirmSmartFilter()
                    else if (e.key === 'Escape') setShowSmartFilterModal(false)
                  }}
                  placeholder="예: 2025 일본 · 즐겨찾기"
                  className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#BF5AF2]"
                />
              </div>
              {smartFilterError && (
                <div className="rounded-lg bg-[#FF453A]/12 border border-[#FF453A]/35 px-3 py-2 text-[11px] text-[#FF6961]">
                  {smartFilterError}
                </div>
              )}
            </div>
            <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#161619] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSmartFilterModal(false)}
                className="px-3.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] text-xs font-medium"
              >
                취소
              </button>
              <button
                type="button"
                disabled={savingSmartFilter}
                onClick={handleConfirmSmartFilter}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#BF5AF2] hover:bg-[#A644DC] disabled:opacity-50 text-white text-xs font-medium"
              >
                {savingSmartFilter && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                스마트 필터 저장
              </button>
            </div>
          </div>
        </div>
      )}

      {showSaveAlbumModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-label="앨범에 저장"
            className={`w-full ${
              saveAlbumMode === 'append' ? 'max-w-3xl' : 'max-w-lg'
            } max-h-[88vh] rounded-2xl border border-white/[0.11] bg-[#1B1B1F] shadow-2xl flex flex-col overflow-hidden transition-[max-width] duration-150`}
          >
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between shrink-0">
              <div>
                <h2 className="text-sm font-semibold text-[#F5F5F7]">
                  {saveAlbumSource === 'selection'
                    ? `선택한 ${selectedIds.size.toLocaleString()}장 앨범에 저장`
                    : linkedFolders.length > 0
                      ? '선택한 폴더 앨범에 저장'
                      : '필터 결과 전체 앨범에 저장'}
                </h2>
                <p className="text-[11px] text-[#98989D] mt-0.5 tabular-nums">
                  {saveAlbumSource === 'selection'
                    ? `직접 선택한 ${selectedIds.size.toLocaleString()}장의 사진만 앨범에 담습니다.`
                    : autoAdd ? '지금 일치하는 사진과 앞으로 조건에 맞는 사진을 자동으로 추가합니다.'
                    : `현재 필터 결과 전체 ${total.toLocaleString()}장을 앨범에 담습니다.`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSaveAlbumModal(false)}
                className="p-1.5 rounded-lg hover:bg-white/[0.08] text-[#98989D] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs overflow-y-auto flex-1 min-h-0">
              {saveAlbumSource === 'filter' && !albumFilter.album_id && (
                <div className="rounded-xl bg-[#111113] p-3 space-y-2">
                  <label className="flex items-center gap-2 text-[#64B5FF] cursor-pointer">
                    <input type="checkbox" checked={autoAdd}
                      onChange={e => setAutoAdd(e.target.checked)} />조건에 맞는 사진 자동 추가
                  </label>
                  <div className="max-h-24 overflow-y-auto text-[#AEAEB2] break-all space-y-0.5">
                    {(linkedFolders.length ? linkedFolders : [albumFilter]).map((f,i) =>
                      <div key={i}>• {describeFilterChips(f).map(c => c.label).join(' · ') || '현재 조건'}</div>)}
                  </div>
                  {(linkedFolders.length > 0 || albumFilter.dir_path != null) && (
                    <label className="flex items-center gap-2 cursor-pointer text-[#E5E5EA]">
                      <input type="checkbox" checked={includeChildren} onChange={e => setIncludeChildren(e.target.checked)} />
                      하위 폴더 포함
                    </label>
                  )}
                  <p className="text-[#98989D] leading-relaxed">
                    기존 사진과 연동 조건은 덮어쓰지 않고 그대로 누적 유지됩니다.
                  </p>
                </div>
              )}
              {/* 2-way mode switcher */}
              <div className="grid grid-cols-2 rounded-lg bg-white/[0.06] p-1 gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setSaveAlbumMode('create')
                    setSaveAlbumError(null)
                  }}
                  className={`py-1.5 rounded-md font-medium transition ${
                    saveAlbumMode === 'create'
                      ? 'bg-[#0A84FF] text-white shadow-sm'
                      : 'text-[#98989D] hover:text-white'
                  }`}
                >
                  새 앨범 만들기
                </button>
                <button
                  type="button"
                  disabled={albums.length === 0}
                  onClick={() => {
                    setSaveAlbumMode('append')
                    setSaveAlbumError(null)
                    if (!saveTargetAlbumId && albums[0]) {
                      setSaveTargetAlbumId(String(albums[0].id))
                    }
                  }}
                  className={`py-1.5 rounded-md font-medium transition disabled:opacity-35 disabled:cursor-not-allowed ${
                    saveAlbumMode === 'append'
                      ? 'bg-[#0A84FF] text-white shadow-sm'
                      : 'text-[#98989D] hover:text-white'
                  }`}
                  title={albums.length === 0 ? '생성된 기존 앨범이 없습니다.' : undefined}
                >
                  기존 앨범에 추가 ({albums.length})
                </button>
              </div>

              {saveAlbumMode === 'create' ? (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <label className="text-[#98989D] font-medium block">새 앨범 이름</label>
                    <input
                      autoFocus
                      value={saveAlbumName}
                      onChange={(e) => {
                        setSaveAlbumName(e.target.value)
                        if (saveAlbumError) setSaveAlbumError(null)
                      }}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return
                        if (e.key === 'Enter') handleConfirmSaveToAlbum()
                        else if (e.key === 'Escape') setShowSaveAlbumModal(false)
                      }}
                      placeholder="예: 2025 오키나와 여행"
                      className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                    />
                    {(() => {
                      const dup = saveAlbumName.trim()
                        ? albums.find(
                            (a) =>
                              a.name.trim().toLowerCase() === saveAlbumName.trim().toLowerCase(),
                          )
                        : undefined
                      if (!dup) return null
                      return (
                        <div className="rounded-lg bg-[#FF9F0A]/12 border border-[#FF9F0A]/35 px-3 py-2 text-[11px] text-[#FFD60A] space-y-1.5">
                          <div>
                            이미 <strong>‘{dup.name}’</strong> 앨범({dup.item_count.toLocaleString()}장)이 있습니다. 새로 만들면 같은 이름의 앨범이 하나 더 생깁니다.
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setSaveAlbumMode('append')
                              setSaveTargetAlbumId(String(dup.id))
                              setSaveAlbumError(null)
                            }}
                            className="px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium text-[11px]"
                          >
                            기존 ‘{dup.name}’ 앨범에 누적 추가하기
                          </button>
                        </div>
                      )
                    })()}
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[#98989D] font-medium block">설명 (선택)</label>
                    <input
                      value={saveAlbumDesc}
                      onChange={(e) => setSaveAlbumDesc(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return
                        if (e.key === 'Enter') handleConfirmSaveToAlbum()
                      }}
                      placeholder="간단한 메모나 설명"
                      className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-[#98989D] font-medium">
                      추가할 앨범 선택 ({albumsSortedByName.length}개)
                    </label>
                    <div className="flex items-center gap-1.5 w-full sm:w-auto">
                      <div className="relative flex-1 sm:w-64">
                        <Search className="w-3.5 h-3.5 text-[#636366] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          value={saveAlbumSearch}
                          onChange={(e) => setSaveAlbumSearch(e.target.value)}
                          placeholder={
                            saveAlbumRegex
                              ? '정규식 검색 (예: ^여행.*20(24|25)|일본)'
                              : '앨범 이름 검색...'
                          }
                          aria-label="추가할 앨범 검색"
                          className={`w-full rounded-lg bg-[#111113] border pl-8 pr-7 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none ${
                            saveAlbumRegex
                              ? 'border-[#BF5AF2]/50 focus:border-[#BF5AF2] font-mono'
                              : 'border-white/[0.1] focus:border-[#0A84FF]'
                          }`}
                        />
                        {saveAlbumSearch && (
                          <button
                            type="button"
                            onClick={() => setSaveAlbumSearch('')}
                            aria-label="앨범 검색 초기화"
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-[#636366] hover:text-white"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setSaveAlbumRegex((v) => !v)}
                        aria-pressed={saveAlbumRegex}
                        aria-label="정규식(Regex) 검색 전환"
                        title="정규식(Regex) 모드 전환 (예: 여행|스냅, ^2025)"
                        className={`px-2 py-1.5 rounded-lg border font-mono text-[11px] font-semibold transition shrink-0 ${
                          saveAlbumRegex
                            ? 'bg-[#BF5AF2]/20 border-[#BF5AF2]/60 text-[#DA8FFF]'
                            : 'bg-white/[0.05] border-white/[0.1] text-[#98989D] hover:text-white hover:bg-white/[0.1]'
                        }`}
                      >
                        .*
                      </button>
                    </div>
                  </div>
                  {(() => {
                    const { items: filtered, regexError } = filterAlbumsByQuery(
                      albumsSortedByName,
                      saveAlbumSearch,
                      saveAlbumRegex,
                    )
                    if (regexError) {
                      return (
                        <div className="rounded-xl border border-[#FF453A]/35 bg-[#FF453A]/10 px-4 py-6 text-center text-[11px] text-[#FF6961] font-mono">
                          정규식 문법 오류: {regexError}
                        </div>
                      )
                    }
                    if (filtered.length === 0) {
                      return (
                        <div className="rounded-xl border border-white/[0.08] bg-[#141417] py-10 text-center text-[#636366]">
                          ‘{saveAlbumSearch.trim()}’와 일치하는 앨범이 없습니다.
                        </div>
                      )
                    }
                    return (
                      <div className="max-h-[52vh] min-h-[240px] overflow-y-auto rounded-xl border border-white/[0.08] bg-[#141417] p-2 grid grid-cols-1 sm:grid-cols-2 gap-1.5 content-start">
                        {filtered.map((a) => {
                          const active = saveTargetAlbumId === String(a.id)
                          return (
                            <button
                              key={a.id}
                              type="button"
                              onClick={() => setSaveTargetAlbumId(String(a.id))}
                              className={`w-full px-3 py-2.5 rounded-lg border flex items-center justify-between gap-2 text-left transition ${
                                active
                                  ? 'bg-[#0A84FF]/20 border-[#0A84FF]/60 text-white shadow-sm'
                                  : 'bg-white/[0.02] border-white/[0.05] text-[#E5E5EA] hover:bg-white/[0.06]'
                              }`}
                            >
                              <span className="font-medium truncate">{a.name}</span>
                              <span className="text-[11px] text-[#98989D] tabular-nums shrink-0">
                                {a.item_count.toLocaleString()}장{a.rules?.length ? ` · 조건 ${a.rules.length}` : ''}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    )
                  })()}
                  {(() => {
                    const targetAlb = albums.find((a) => String(a.id) === saveTargetAlbumId)
                    if (!targetAlb?.rules?.length) return null
                    return (
                      <div className="rounded-lg bg-[#141417] border border-white/[0.07] p-2.5 space-y-1 text-[11px]">
                        <div className="text-[#64B5FF] font-medium">
                          현재 ‘{targetAlb.name}’에 누적된 조건 ({targetAlb.rules.length}개 · 유지됨)
                        </div>
                        <div className="max-h-20 overflow-y-auto space-y-0.5 text-[#98989D]">
                          {targetAlb.rules.map((r) => (
                            <div key={r.id} className="truncate">
                              • {describeFilterChips(r.filter).map((c) => c.label).join(' · ') || '필터'}
                              {r.recursive ? ' (하위 포함)' : ''}
                            </div>
                          ))}
                        </div>
                      </div>
                    )
                  })()}
                </div>
              )}

              {saveAlbumError && (
                <div className="rounded-lg bg-[#FF453A]/12 border border-[#FF453A]/35 px-3 py-2 text-[11px] text-[#FF6961]">
                  {saveAlbumError}
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#161619] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSaveAlbumModal(false)}
                className="px-3.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] text-xs font-medium"
              >
                취소
              </button>
              <button
                type="button"
                disabled={savingToAlbum}
                onClick={handleConfirmSaveToAlbum}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-white text-xs font-medium"
              >
                {savingToAlbum && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {saveAlbumMode === 'create'
                  ? saveAlbumSource === 'selection'
                    ? `선택 ${selectedIds.size.toLocaleString()}장으로 생성`
                    : '새 앨범으로 저장'
                  : saveAlbumSource === 'selection'
                    ? `선택 ${selectedIds.size.toLocaleString()}장 추가`
                    : '선택한 앨범에 추가'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showCreateAlbumModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-white/[0.12] bg-[#1B1B1F] shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-[#FF375F]" />
                <h2 className="text-sm font-semibold text-[#F5F5F7]">새 앨범 만들기</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateAlbumModal(false)}
                className="p-1 rounded-md hover:bg-white/[0.08] text-[#98989D] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3.5 text-xs">
              <div className="space-y-1.5">
                <label className="text-[#98989D] font-medium block">앨범 이름</label>
                <input
                  autoFocus
                  value={modalAlbumName}
                  onChange={(e) => {
                    setModalAlbumName(e.target.value)
                    setAlbumFormError(null)
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (e.key === 'Enter') handleCreateAlbum(modalAlbumName, modalAlbumDesc)
                  }}
                  placeholder="예: 2025 오키나와 여행"
                  className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                />
                {(() => {
                  const dup = modalAlbumName.trim()
                    ? albums.find(
                        (a) =>
                          a.name.trim().toLowerCase() === modalAlbumName.trim().toLowerCase(),
                      )
                    : undefined
                  if (!dup) return null
                  return (
                    <div className="rounded-lg bg-[#FF9F0A]/12 border border-[#FF9F0A]/35 px-3 py-2 text-[11px] text-[#FFD60A] space-y-1.5">
                      <div>
                        이미 <strong>‘{dup.name}’</strong> 앨범({dup.item_count.toLocaleString()}장)이 있습니다.
                      </div>
                      {tab === 'directories' && (
                        <button
                          type="button"
                          onClick={() => {
                            setQuickTargetAlbumId(String(dup.id))
                            setLastAppendAlbumId(String(dup.id))
                            setShowCreateAlbumModal(false)
                            setModalAlbumName('')
                            setModalAlbumDesc('')
                          }}
                          className="px-2.5 py-1 rounded-md bg-[#0A84FF] hover:bg-[#0071E3] text-white font-medium text-[11px]"
                        >
                          기존 ‘{dup.name}’ 앨범 선택하기
                        </button>
                      )}
                    </div>
                  )
                })()}
              </div>
              <div className="space-y-1.5">
                <label className="text-[#98989D] font-medium block">설명 (선택)</label>
                <input
                  value={modalAlbumDesc}
                  onChange={(e) => setModalAlbumDesc(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (e.key === 'Enter') handleCreateAlbum(modalAlbumName, modalAlbumDesc)
                  }}
                  placeholder="간단한 메모나 설명"
                  className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                />
              </div>
              {albumFormError && (
                <div className="rounded-lg bg-[#FF453A]/12 border border-[#FF453A]/35 px-3 py-2 text-[11px] text-[#FF6961]">
                  {albumFormError}
                </div>
              )}
            </div>
            <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#161619] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCreateAlbumModal(false)}
                className="px-3.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] text-xs font-medium"
              >
                취소
              </button>
              <button
                type="button"
                disabled={creatingAlbum}
                onClick={() => handleCreateAlbum(modalAlbumName, modalAlbumDesc)}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-white text-xs font-medium"
              >
                {creatingAlbum && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                앨범 생성
              </button>
            </div>
          </div>
        </div>
      )}

      {editingAlbumRule && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-label="연동 조건 수정"
            className="w-full max-w-md max-h-[90vh] rounded-2xl border border-white/[0.12] bg-[#1B1B1F] shadow-2xl overflow-y-auto"
          >
            <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-[#F5F5F7]">연동 조건 수정</h2>
                <p className="text-[11px] text-[#98989D] mt-0.5">
                  ‘{editingAlbumRule.albumName}’ 앨범의 자동 추가 조건을 수정합니다. 기존 사진은 유지됩니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingAlbumRule(null)}
                className="p-1 rounded-md hover:bg-white/[0.08] text-[#98989D] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3.5 text-xs">
              {storages.length > 0 && (
                <div className="space-y-1.5">
                  <label className="text-[#98989D] font-medium block">DAS 스토리지</label>
                  <select
                    value={editingAlbumRule.filter.storage_id ?? ''}
                    onChange={(e) => {
                      const val = e.target.value ? Number(e.target.value) : undefined
                      setEditingAlbumRule((prev) =>
                        prev
                          ? {
                              ...prev,
                              filter: {
                                ...prev.filter,
                                storage_id: val,
                                dir_path: val == null ? undefined : (prev.filter.dir_path ?? ''),
                              },
                            }
                          : null,
                      )
                    }}
                    className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7]"
                  >
                    <option value="">전체 스토리지</option>
                    {storages.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {editingAlbumRule.filter.storage_id != null && (
                <div className="space-y-1.5">
                  <label className="text-[#98989D] font-medium block">폴더 경로 (스토리지 기준 상대 경로)</label>
                  <input
                    value={editingAlbumRule.filter.dir_path ?? ''}
                    onChange={(e) =>
                      setEditingAlbumRule((prev) =>
                        prev
                          ? {
                              ...prev,
                              filter: { ...prev.filter, dir_path: e.target.value },
                            }
                          : null,
                      )
                    }
                    placeholder="비워두면 스토리지 최상단 전체"
                    className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 font-mono text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                  />
                  {directories.filter((d) => d.storage_id === editingAlbumRule.filter.storage_id).length > 0 && (
                    <select
                      value=""
                      onChange={(e) => {
                        if (e.target.value === '__NONE__') return
                        setEditingAlbumRule((prev) =>
                          prev
                            ? { ...prev, filter: { ...prev.filter, dir_path: e.target.value } }
                            : null,
                        )
                      }}
                      className="w-full rounded-lg bg-[#141417] border border-white/[0.08] px-2.5 py-1.5 text-[11px] text-[#AEAEB2]"
                    >
                      <option value="__NONE__">인덱싱된 폴더에서 빠른 선택...</option>
                      {directories
                        .filter((d) => d.storage_id === editingAlbumRule.filter.storage_id)
                        .slice(0, 100)
                        .map((d) => (
                          <option key={`${d.storage_id}:${d.dir_path}`} value={d.dir_path}>
                            /{d.dir_path || '루트'} ({d.item_count}장)
                          </option>
                        ))}
                    </select>
                  )}
                  <label className="flex items-center gap-2 pt-1 text-[#E5E5EA] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editingAlbumRule.recursive}
                      onChange={(e) =>
                        setEditingAlbumRule((prev) =>
                          prev ? { ...prev, recursive: e.target.checked } : null,
                        )
                      }
                    />
                    하위 폴더 포함
                  </label>
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-[#98989D] font-medium block">검색어 / #태그 (선택)</label>
                <input
                  value={editingAlbumRule.filter.q ?? ''}
                  onChange={(e) =>
                    setEditingAlbumRule((prev) =>
                      prev
                        ? {
                            ...prev,
                            filter: {
                              ...prev.filter,
                              q: e.target.value.trim() ? e.target.value : undefined,
                            },
                          }
                        : null,
                    )
                  }
                  placeholder="예: #스냅사진, 오키나와"
                  className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-3 py-2 text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-[#98989D] font-medium block">미디어 유형</label>
                  <select
                    value={editingAlbumRule.filter.media_type ?? ''}
                    onChange={(e) =>
                      setEditingAlbumRule((prev) =>
                        prev
                          ? {
                              ...prev,
                              filter: {
                                ...prev.filter,
                                media_type: e.target.value || undefined,
                              },
                            }
                          : null,
                      )
                    }
                    className="w-full rounded-lg bg-[#111113] border border-white/[0.1] px-2.5 py-2 text-[#F5F5F7]"
                  >
                    <option value="">전체</option>
                    <option value="photo">사진</option>
                    <option value="raw">RAW</option>
                    <option value="video">동영상</option>
                    <option value="photo,raw">사진 · RAW</option>
                  </select>
                </div>
                <div className="space-y-1.5">
                  <label className="text-[#98989D] font-medium block">즐겨찾기 조건</label>
                  <label className="flex items-center gap-2 pt-2 text-[#E5E5EA] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editingAlbumRule.filter.favorite === true}
                      onChange={(e) =>
                        setEditingAlbumRule((prev) =>
                          prev
                            ? {
                                ...prev,
                                filter: {
                                  ...prev.filter,
                                  favorite: e.target.checked ? true : undefined,
                                },
                              }
                            : null,
                        )
                      }
                    />
                    즐겨찾기만 포함
                  </label>
                </div>
              </div>

              {editRuleError && (
                <div className="rounded-lg bg-[#FF453A]/12 border border-[#FF453A]/35 px-3 py-2 text-[11px] text-[#FF6961]">
                  {editRuleError}
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#161619] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingAlbumRule(null)}
                className="px-3.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA] text-xs font-medium"
              >
                취소
              </button>
              <button
                type="button"
                disabled={savingAlbumRule}
                onClick={handleSaveEditedAlbumRule}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-white text-xs font-medium"
              >
                {savingAlbumRule && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                조건 저장 및 반영
              </button>
            </div>
          </div>
        </div>
      )}

      <AIInstallProgressModal
        open={showAIInstallModal}
        readiness={aiReadiness}
        onClose={() => setShowAIInstallModal(false)}
        onRetry={() => {
          if (aiReadiness.pet?.op_state === 'error' && aiReadiness.face.op_state !== 'error' && aiReadiness.scene.op_state !== 'error') {
            void triggerAIInstall('pet')
          } else if (aiReadiness.geo?.op_state === 'error' && aiReadiness.face.op_state !== 'error' && aiReadiness.scene.op_state !== 'error') {
            void triggerAIInstall('geo')
          } else {
            void triggerAIInstall('both')
          }
        }}
        onOpenPeople={() => setTab('people')}
      />

      {detailId != null && (
        <LazyErrorBoundary
          overlay
          onDismiss={() => {
            setDetailId(null)
            setDetailNavIds(null)
          }}
        >
          <Suspense fallback={null}>
            <DetailModal
              reid={aiStatus.reid}
              mediaId={detailId}
              onClose={() => {
                setDetailId(null)
                setDetailNavIds(null)
              }}
              onNavigate={navigateDetail}
              onSelectId={setDetailId}
              onUpdated={() => {
                if (tab === 'timeline' || tab === 'raw') loadMedia(true)
                loadMetaState()
              }}
              onNotify={notify}
              isLocalClient={isLocalClient}
            />
          </Suspense>
        </LazyErrorBoundary>
      )}

      {toast && (
        <div className="fixed top-4 right-4 z-50 rounded-xl border border-white/[0.12] bg-[#1C1C20]/95 backdrop-blur-xl px-4 py-2.5 text-xs text-[#F5F5F7] shadow-2xl">
          {toast}
        </div>
      )}

      <FooterStatusBar
        status={indexerStatus}
        aiStatus={aiStatus}
        aiReadiness={aiReadiness}
        mobileBackupActivity={mobileBackupActivity}
        storages={storages}
        onOpenAudit={() => setTab('audit')}
        onOpenPeople={() => {
          if (aiReadiness.any_ready && !aiReadiness.any_busy) setTab('people')
        }}
        onRefresh={loadMetaState}
        onNotify={notify}
      />
      {confirmDialog}

      {authRequired && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Dasfolio 소유자 로그인"
          className="fixed inset-0 z-[70] bg-[#0B0B0D]/92 backdrop-blur-2xl flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleOwnerLogin}
            className="w-full max-w-sm rounded-2xl border border-white/[0.12] bg-[#1C1C20] shadow-2xl p-6 space-y-4"
          >
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-[#0A84FF]/15 text-[#409CFF] flex items-center justify-center">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[#F5F5F7]">Dasfolio 잠금 해제</h2>
                <p className="text-[11px] text-[#98989D]">
                  소유자 비밀번호를 입력해 아카이브에 접속하세요.
                </p>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="owner-login-password" className="block text-xs text-[#98989D]">
                소유자 비밀번호
              </label>
              <input
                id="owner-login-password"
                type="password"
                autoFocus
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                placeholder="비밀번호 입력"
                className="w-full rounded-lg bg-[#111113] border border-white/[0.12] px-3 py-2 text-sm text-[#F5F5F7] placeholder:text-[#636366] focus:border-[#0A84FF] focus:outline-none"
              />
              {authError && <p className="text-[11px] text-[#FF453A]">{authError}</p>}
            </div>

            <button
              type="submit"
              disabled={authSubmitting}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white transition"
            >
              {authSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              잠금 해제
            </button>
          </form>
        </div>
      )}

      {publicShareTarget && (
        <PublicShareModal
          albumId={publicShareTarget.albumId}
          mediaIds={publicShareTarget.mediaIds}
          sourceLabel={publicShareTarget.sourceLabel}
          onClose={() => setPublicShareTarget(null)}
          onOpenSettings={() => {
            setPublicShareTarget(null)
            setTab('settings')
          }}
          onShareCreated={() => {
            notify('외부 공유 링크를 생성했습니다.')
          }}
          onNotify={notify}
        />
      )}

      {diagModalReport && diagModalReport.issues.length > 0 && (
        <SelfDiagnosticModal
          report={diagModalReport}
          healing={diagHealing}
          onDismiss={() => {
            const fp = diagModalReport.issues
              .map((i) => `${i.code}:${i.target}`)
              .sort()
              .join('|')
            dismissedDiagKeyRef.current = fp
            setDiagModalReport(null)
          }}
          onConfirmHeal={async (enableAutoHeal) => {
            setDiagHealing(true)
            const isClientStall = diagModalReport.issues.every(
              (i) => i.code === 'client_connection_stalled',
            )
            try {
              if (isClientStall) {
                sharedEventsRef.current?.close()
                sharedEventsRef.current = null
                try {
                  await api.runSystemSelfHeal('all', enableAutoHeal)
                } catch {
                  // Server may still be unreachable; reload will re-establish fresh sockets
                }
                window.location.reload()
                return
              }
              const res = await api.runSystemSelfHeal('all', enableAutoHeal)
              dismissedDiagKeyRef.current = null
              setDiagModalReport(null)
              notify(`자동 복구 완료: ${res.summary}`)
              void loadMetaState()
            } catch (e) {
              notify(e instanceof Error ? e.message : '자동 복구 실패')
            } finally {
              setDiagHealing(false)
            }
          }}
        />
      )}
    </div>
  )
}
