import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  FolderOpen,
  Globe,
  HardDrive,
  Layers,
  ListFilter,
  MapPin,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Share2,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { api, formatBytes } from '../api'
import type { FolderTagRule, SettingsPayload, StorageItem } from '../types'
import {
  SETTINGS_TREE_GROUPS,
  filterSettingsTree,
  findSettingsItem,
  type SettingsGroupId,
  type SettingsSectionId,
} from '../utils/settingsTree'
import { AIModelManager } from './AIModelManager'
import { useConfirmDialog } from './ConfirmDialog'
import { DirPickerModal } from './DirPickerModal'
import { MobileConnectSettings } from './MobileConnectSettings'
import { PublicShareSettings } from './PublicShareSettings'
import { SelfDiagnosticSettings } from './SelfDiagnosticSettings'

type RuntimeSettings = SettingsPayload['runtime']

function normalizeRuntimeForCompare(rt: RuntimeSettings, excludePatterns?: string[]): string {
  const normalized: RuntimeSettings = {
    ...rt,
    folder_tag_rules: rt.folder_tag_rules || [],
    global_exclude_patterns:
      excludePatterns !== undefined ? excludePatterns : rt.global_exclude_patterns || [],
  }
  return JSON.stringify(normalized)
}

function parseExcludePatterns(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

interface Props {
  settings: SettingsPayload | null
  storages: StorageItem[]
  onReloadAll: () => void
  onOpenInstallProgress: () => void
  onNotify: (msg: string) => void
}

export function SettingsView({ settings, storages, onReloadAll, onOpenInstallProgress, onNotify }: Props) {
  const [runtime, setRuntime] = useState<SettingsPayload['runtime'] | null>(null)
  const [baselineRuntime, setBaselineRuntime] = useState<SettingsPayload['runtime'] | null>(null)
  const [bootstrap, setBootstrap] = useState<SettingsPayload['bootstrap'] | null>(null)
  const [dbPathInput, setDbPathInput] = useState('')
  const [dbSwitchMode, setDbSwitchMode] = useState<'migrate' | 'connect' | 'create'>('migrate')
  const [ownerPassword, setOwnerPassword] = useState('')
  const [excludeText, setExcludeText] = useState('')
  const [savingRuntime, setSavingRuntime] = useState(false)
  const [reidRunning, setReidRunning] = useState(false)
  const [geoStarting, setGeoStarting] = useState(false)
  const [petStarting, setPetStarting] = useState(false)
  const [folderGeoRunning, setFolderGeoRunning] = useState(false)
  const [clearingGeo, setClearingGeo] = useState(false)
  const initializedRef = useRef(false)
  const dirtyRuntimeRef = useRef(false)

  const [newStorageName, setNewStorageName] = useState('')
  const [newStoragePath, setNewStoragePath] = useState('')
  const [newStoragePaths, setNewStoragePaths] = useState<string[]>([])
  const [newStorageThumbLoc, setNewStorageThumbLoc] = useState<'local' | 'das'>('local')
  const [newStorageAutoSync, setNewStorageAutoSync] = useState(true)
  const [deletingStorageId, setDeletingStorageId] = useState<number | null>(null)
  const { confirmAction, dialog: confirmDialog } = useConfirmDialog()

  const [newRuleKeyword, setNewRuleKeyword] = useState('')
  const [newRuleTagName, setNewRuleTagName] = useState('')
  const [newRuleMatchMode, setNewRuleMatchMode] = useState<'contains' | 'exact'>('contains')

  const [activeSection, setActiveSection] = useState<SettingsSectionId>('das')
  const [visitedSections, setVisitedSections] = useState<Record<string, boolean>>({ das: true })
  const [treeQuery, setTreeQuery] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<Record<SettingsGroupId, boolean>>({
    storage: false,
    organize: false,
    connect: false,
    system: false,
  })
  const filteredTree = useMemo(() => filterSettingsTree(treeQuery), [treeQuery])
  const activeMeta = useMemo(() => findSettingsItem(activeSection), [activeSection])
  const showSection = (id: Exclude<SettingsSectionId, 'all'>) =>
    activeSection === 'all' || activeSection === id
  const isSectionMounted = (id: Exclude<SettingsSectionId, 'all'>) =>
    showSection(id) || Boolean(visitedSections[id])

  function selectSection(next: SettingsSectionId) {
    setActiveSection(next)
    if (next === 'all') {
      setVisitedSections({
        das: true,
        paths: true,
        indexing: true,
        'auto-tags': true,
        ai: true,
        mobile: true,
        'public-share': true,
        network: true,
        diagnostics: true,
      })
    } else {
      setVisitedSections((prev) => (prev[next] ? prev : { ...prev, [next]: true }))
    }
  }

  function toggleTreeGroup(groupId: SettingsGroupId) {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }))
  }

  function renderSectionIcon(id: Exclude<SettingsSectionId, 'all'>) {
    switch (id) {
      case 'das':
        return <HardDrive className="w-3.5 h-3.5 shrink-0" />
      case 'paths':
        return <Layers className="w-3.5 h-3.5 shrink-0" />
      case 'indexing':
        return <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
      case 'auto-tags':
        return <Tag className="w-3.5 h-3.5 shrink-0" />
      case 'ai':
        return <Cpu className="w-3.5 h-3.5 shrink-0" />
      case 'mobile':
        return <Smartphone className="w-3.5 h-3.5 shrink-0" />
      case 'public-share':
        return <Share2 className="w-3.5 h-3.5 shrink-0" />
      case 'network':
        return <Globe className="w-3.5 h-3.5 shrink-0" />
      case 'diagnostics':
        return <Activity className="w-3.5 h-3.5 shrink-0" />
    }
  }
  const [applyingFolderRules, setApplyingFolderRules] = useState(false)

  const [backups, setBackups] = useState<
    Array<{ storage_name: string; path: string; filename: string; size_bytes: number; mtime: number }>
  >([])
  const [exportingBackup, setExportingBackup] = useState(false)
  const [restoringBackup, setRestoringBackup] = useState(false)
  const [lastExportedBackup, setLastExportedBackup] = useState<{
    path: string
    filename: string
    size_bytes: number
  } | null>(null)

  const [pickerTarget, setPickerTarget] = useState<
    | null
    | 'new_storage'
    | 'db_dir'
    | 'local_thumb'
    | 'local_preview'
    | 'backup_export_dir'
    | 'backup_restore_file'
    | { type: 'mobile_backup_base'; storage: StorageItem }
  >(null)

  const hasUnsavedRuntimeChanges = useMemo(() => {
    if (!runtime || !baselineRuntime) return false
    const currentPatterns = parseExcludePatterns(excludeText)
    return (
      normalizeRuntimeForCompare(runtime, currentPatterns) !==
      normalizeRuntimeForCompare(baselineRuntime)
    )
  }, [runtime, baselineRuntime, excludeText])

  const hasFaceThresholdChanges = useMemo(() => {
    if (!runtime || !baselineRuntime) return false
    return (
      runtime.face_reid_auto_threshold !== baselineRuntime.face_reid_auto_threshold ||
      runtime.face_reid_review_threshold !== baselineRuntime.face_reid_review_threshold ||
      runtime.face_reid_margin_threshold !== baselineRuntime.face_reid_margin_threshold ||
      runtime.pet_auto_confirm_enabled !== baselineRuntime.pet_auto_confirm_enabled ||
      runtime.pet_reid_auto_threshold !== baselineRuntime.pet_reid_auto_threshold ||
      runtime.pet_reid_review_threshold !== baselineRuntime.pet_reid_review_threshold ||
      runtime.pet_reid_margin_threshold !== baselineRuntime.pet_reid_margin_threshold
    )
  }, [runtime, baselineRuntime])

  dirtyRuntimeRef.current = hasUnsavedRuntimeChanges

  useEffect(() => {
    if (!settings) return
    const nextRuntime: RuntimeSettings = {
      ...settings.runtime,
      folder_tag_rules: settings.runtime.folder_tag_rules || [],
      global_exclude_patterns: settings.runtime.global_exclude_patterns || [],
    }
    if (!initializedRef.current || !dirtyRuntimeRef.current) {
      setRuntime(nextRuntime)
      setBaselineRuntime(nextRuntime)
      setExcludeText(nextRuntime.global_exclude_patterns.join(', '))
    } else {
      // Model IDs are mutated exclusively via /api/ai/models/switch — always keep them synced
      // even while other runtime fields are dirty so saving never submits stale model IDs (HTTP 400).
      const modelPatch = {
        face_model_id: nextRuntime.face_model_id,
        scene_model_id: nextRuntime.scene_model_id,
        geo_model_id: nextRuntime.geo_model_id,
        pet_model_id: nextRuntime.pet_model_id,
      }
      setRuntime((prev) => (prev ? { ...prev, ...modelPatch } : nextRuntime))
      setBaselineRuntime((prev) => (prev ? { ...prev, ...modelPatch } : nextRuntime))
    }
    if (!initializedRef.current) {
      setBootstrap({ ...settings.bootstrap })
      setDbPathInput(settings.bootstrap.db_path)
      initializedRef.current = true
    } else if (!dirtyRuntimeRef.current) {
      setBootstrap({ ...settings.bootstrap })
      setDbPathInput(settings.bootstrap.db_path)
    }
  }, [settings])

  async function loadBackups() {
    try {
      const res = await api.listBackups()
      setBackups(res.backups)
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    loadBackups()
  }, [storages])

  if (!runtime || !bootstrap || !settings) {
    return <div className="p-8 text-xs text-[#636366]">설정을 불러오는 중...</div>
  }

  async function saveRuntime(silent = false): Promise<boolean> {
    if (!runtime) return false
    setSavingRuntime(true)
    try {
      const patterns = parseExcludePatterns(excludeText)
      const {
        face_model_id: _fm,
        scene_model_id: _sm,
        geo_model_id: _gm,
        pet_model_id: _pm,
        ...editableRuntime
      } = runtime
      const payload: Partial<RuntimeSettings> = {
        ...editableRuntime,
        folder_tag_rules: runtime.folder_tag_rules || [],
        global_exclude_patterns: patterns,
      }
      const res = await api.patchRuntimeSettings(payload)
      const synced: RuntimeSettings = {
        ...runtime,
        ...(res.runtime || {}),
        folder_tag_rules: (res.runtime?.folder_tag_rules ?? runtime.folder_tag_rules) || [],
        global_exclude_patterns: (res.runtime?.global_exclude_patterns ?? patterns) || [],
      }
      setRuntime(synced)
      setBaselineRuntime(synced)
      setExcludeText(synced.global_exclude_patterns.join(', '))
      dirtyRuntimeRef.current = false
      if (!silent) {
        onNotify(
          res.reid
            ? `설정을 저장하고 Face Re-ID를 재적용했습니다 (자동 확정 ${res.reid.auto_confirmed}건 · 확인 필요 ${res.reid.needs_review}건)`
            : '설정을 저장했습니다.',
        )
        onReloadAll()
      }
      return true
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '설정 저장 실패')
      return false
    } finally {
      setSavingRuntime(false)
    }
  }

  function discardRuntimeChanges() {
    if (!baselineRuntime) return
    setRuntime({
      ...baselineRuntime,
      folder_tag_rules: baselineRuntime.folder_tag_rules || [],
      global_exclude_patterns: baselineRuntime.global_exclude_patterns || [],
    })
    setExcludeText((baselineRuntime.global_exclude_patterns || []).join(', '))
    dirtyRuntimeRef.current = false
  }

  async function saveRuntimeAndRunReID() {
    if (!runtime) return
    setReidRunning(true)
    try {
      if (hasUnsavedRuntimeChanges) {
        const ok = await saveRuntime(true)
        if (!ok) return
      }
      const res = await api.runReID()
      const r = res.reid || { auto_confirmed: 0, needs_review: 0, unassigned: 0 }
      onNotify(
        `Face Re-ID 재실행 완료 — 자동 확정 ${r.auto_confirmed}건 · 확인 필요 ${r.needs_review}건 · 미분류 ${r.unassigned}건`,
      )
      onReloadAll()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : 'Re-ID 재실행 실패')
    } finally {
      setReidRunning(false)
    }
  }

  async function saveRuntimeAndRunGeo(reprocessAll = false) {
    if (!runtime) return
    setGeoStarting(true)
    try {
      if (hasUnsavedRuntimeChanges) {
        const ok = await saveRuntime(true)
        if (!ok) return
      }
      await api.startAI({ mode: 'geo', reprocess_all_geo: reprocessAll })
      onNotify(
        reprocessAll
          ? 'GPS 없는 사진에 대해 GeoCLIP AI 위치 추정을 다시 실행합니다.'
          : 'GPS·날짜가 없는 사진에 대해 GeoCLIP AI 위치 추정을 시작했습니다.',
      )
      onReloadAll()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'AI 위치 추정 실행 실패'
      if (msg.includes('설치되지 않았')) {
        try {
          onOpenInstallProgress()
          await api.installAIModels('geo')
          onNotify('GeoCLIP 전용 위치 추정 모델 다운로드를 시작했습니다. 설치 완료 후 다시 눌러 주세요.')
          onReloadAll()
          return
        } catch (installErr) {
          onNotify(installErr instanceof Error ? installErr.message : 'GeoCLIP 모델 설치 실패')
          return
        }
      }
      onNotify(msg)
    } finally {
      setGeoStarting(false)
    }
  }

  async function saveRuntimeAndRunPet(reprocessAll = false) {
    if (!runtime) return
    if (!runtime.pet_detect_cat && !runtime.pet_detect_dog) {
      onNotify('먼저 고양이 또는 강아지 중 하나 이상을 선택해 주세요.')
      return
    }
    setPetStarting(true)
    try {
      const ok = await saveRuntime(true)
      if (!ok) return
      await api.startAI({ mode: 'pet', reprocess_all_pet: reprocessAll })
      onNotify(
        reprocessAll
          ? '설정 저장 완료 — 선택한 반려동물 종으로 전체 사진을 다시 스캔합니다.'
          : '설정 저장 완료 — 선택한 반려동물 종의 감지 및 개체 임베딩 분석을 시작했습니다.',
      )
      onReloadAll()
    } catch (e) {
      const msg = e instanceof Error ? e.message : '반려동물 분석 실행 실패'
      if (msg.includes('설치되지 않았')) {
        try {
          onOpenInstallProgress()
          await api.installAIModels('pet')
          onNotify('반려동물 개체 모델(DINOv2 · Apache 2.0) 다운로드를 시작했습니다. 설치 완료 후 다시 눌러 주세요.')
          onReloadAll()
          return
        } catch (installErr) {
          onNotify(installErr instanceof Error ? installErr.message : '반려동물 모델 설치 실패')
          return
        }
      }
      onNotify(msg)
    } finally {
      setPetStarting(false)
    }
  }

  async function runFolderGeoNow() {
    setFolderGeoRunning(true)
    try {
      const res = await api.inferLocationsFromFolders()
      onNotify(
        `폴더 기반 위치 분류 완료 — 총 ${res.total_inferred.toLocaleString()}장 반영 (폴더 GPS 합의 ${res.by_folder_consensus.toLocaleString()}건 · 폴더명 인식 ${res.by_folder_name.toLocaleString()}건)`,
      )
      onReloadAll()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '폴더 기반 위치 분류 실패')
    } finally {
      setFolderGeoRunning(false)
    }
  }

  async function clearAllAIGeoNow() {
    setClearingGeo(true)
    try {
      const res = await api.clearAILocations(false)
      onNotify(`GeoCLIP AI 추정 위치 ${res.cleared.toLocaleString()}건을 모두 삭제했습니다. (EXIF · 시간 · 폴더 위치는 유지됨)`)
      onReloadAll()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : 'AI 추정 위치 삭제 실패')
    } finally {
      setClearingGeo(false)
    }
  }

  function handleAddFolderRule() {
    if (!runtime) return
    const kw = newRuleKeyword.trim()
    if (!kw) {
      onNotify('폴더명 키워드(예: 스냅사진)를 입력해 주세요.')
      return
    }
    const tag = newRuleTagName.trim() || kw
    const nextRule: FolderTagRule = {
      keyword: kw,
      tag_name: tag,
      match_mode: newRuleMatchMode,
      enabled: true,
    }
    const exists = (runtime.folder_tag_rules || []).some(
      (r) =>
        r.keyword.toLowerCase() === kw.toLowerCase() &&
        r.match_mode === newRuleMatchMode &&
        (r.tag_name || r.keyword).toLowerCase() === tag.toLowerCase(),
    )
    if (exists) {
      onNotify('이미 같은 폴더 태그 규칙이 등록되어 있습니다.')
      return
    }
    setRuntime({
      ...runtime,
      folder_tag_rules: [...(runtime.folder_tag_rules || []), nextRule],
    })
    setNewRuleKeyword('')
    setNewRuleTagName('')
  }

  async function handleSaveAndApplyFolderRules() {
    if (!runtime) return
    setApplyingFolderRules(true)
    try {
      const patterns = parseExcludePatterns(excludeText)
      const payload: RuntimeSettings = {
        ...runtime,
        folder_tag_rules: runtime.folder_tag_rules || [],
        global_exclude_patterns: patterns,
      }
      await api.patchRuntimeSettings(payload)
      setRuntime(payload)
      setBaselineRuntime(payload)
      setExcludeText(patterns.join(', '))
      dirtyRuntimeRef.current = false
      const res = await api.applyFolderTagRules()
      onNotify(
        `폴더 태그 규칙 저장 및 적용 완료 — 전체 ${res.scanned_media.toLocaleString()}건 중 ${res.matched_media.toLocaleString()}건에 태그 ${res.tags_attached.toLocaleString()}개 반영`,
      )
      onReloadAll()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '폴더 태그 적용 실패')
    } finally {
      setApplyingFolderRules(false)
    }
  }

  async function saveBootstrap() {
    if (!bootstrap) return
    if (
      bootstrap.auth_mode === 'owner_token' &&
      settings?.bootstrap.auth_mode !== 'owner_token' &&
      !ownerPassword.trim()
    ) {
      onNotify('소유자 인증 모드를 켜려면 비밀번호를 먼저 입력해 주세요.')
      return
    }
    try {
      const payload: Record<string, unknown> = {
        local_thumb_dir: bootstrap.local_thumb_dir,
        local_preview_dir: bootstrap.local_preview_dir,
        host: bootstrap.host,
        port: Number(bootstrap.port),
        auth_mode: bootstrap.auth_mode,
        app_window_mode: bootstrap.app_window_mode,
        auto_open_browser: bootstrap.auto_open_browser,
      }
      if (ownerPassword.trim()) payload.owner_password = ownerPassword.trim()
      const res = await api.patchBootstrapSettings(payload)
      setOwnerPassword('')
      onNotify(
        res.restart_required
          ? '저장했습니다. 호스트/포트 변경은 앱 재시작 후 적용됩니다.'
          : '시스템·경로 설정을 저장했습니다.',
      )
      onReloadAll()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '시스템 설정 저장 실패')
    }
  }

  async function handleDbSwitch() {
    if (!dbPathInput.trim()) return
    try {
      await api.switchDbPath(dbPathInput.trim(), dbSwitchMode)
      onNotify(`코어 DB 경로를 전환했습니다 (${dbSwitchMode}).`)
      onReloadAll()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : 'DB 경로 전환 실패')
    }
  }

  async function handleAddStorage() {
    const targets =
      newStoragePaths.length > 0
        ? newStoragePaths
        : newStoragePath.trim()
          ? [newStoragePath.trim()]
          : []
    if (targets.length === 0) {
      onNotify('DAS 사진 최상단 경로를 선택해 주세요.')
      return
    }
    try {
      if (targets.length === 1) {
        const cleanPath = targets[0]
        await api.createStorage({
          name: newStorageName.trim() || cleanPath.split('/').filter(Boolean).pop() || '내 DAS',
          root_abs_path: cleanPath,
          thumb_location: newStorageThumbLoc,
          auto_sync_enabled: newStorageAutoSync,
          start_scan_now: true,
        })
        onNotify('DAS 경로를 등록하고 인덱싱을 시작했습니다.')
      } else {
        const prefix = newStorageName.trim()
        let created = 0
        let skipped = 0
        for (const p of targets) {
          const base = p.split('/').filter(Boolean).pop() || '내 DAS'
          try {
            await api.createStorage({
              name: prefix ? `${prefix} · ${base}` : base,
              root_abs_path: p,
              thumb_location: newStorageThumbLoc,
              auto_sync_enabled: newStorageAutoSync,
              start_scan_now: false,
            })
            created += 1
          } catch {
            skipped += 1
          }
        }
        if (created === 0) {
          onNotify('선택한 경로가 이미 등록되어 있거나 등록에 실패했습니다.')
          return
        }
        try {
          await api.startIndexer(undefined, 'incremental')
        } catch {
          // already running
        }
        onNotify(
          `${created}개 DAS 경로를 일괄 등록하고 인덱싱을 시작했습니다.${skipped > 0 ? ` (${skipped}개 건너뜀)` : ''}`,
        )
      }
      setNewStorageName('')
      setNewStoragePath('')
      setNewStoragePaths([])
      onReloadAll()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : 'DAS 등록 실패')
    }
  }

  return (
    <div className="max-w-6xl mx-auto w-full px-5 lg:px-7 py-6 pb-28">
      <header className="flex flex-wrap items-end justify-between gap-4 pb-4 mb-6 border-b border-white/[0.07]">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[#F5F5F7]">설정</h1>
          <p className="text-xs text-[#98989D] mt-1">
            {activeMeta
              ? `${activeMeta.label} — ${activeMeta.description}`
              : 'DAS 경로, 3계층 저장 위치, 인덱싱 정책, AI 모델, 모바일 권한 및 시스템 설정'}
          </p>
        </div>
        <button
          onClick={() => saveRuntime()}
          disabled={savingRuntime}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-white text-xs font-medium transition"
        >
          <Save className="w-3.5 h-3.5" />
          {savingRuntime ? '저장 중…' : hasUnsavedRuntimeChanges ? '변경사항 저장' : '저장'}
        </button>
      </header>

      <div className="flex flex-col lg:flex-row items-start gap-6">
        {/* Settings Tree Navigation */}
        <aside
          aria-label="설정 카테고리 트리"
          className="w-full lg:w-60 shrink-0 lg:sticky lg:top-6 rounded-xl border border-white/[0.07] bg-[#16161A]/95 p-3 space-y-3"
        >
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#636366] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={treeQuery}
              onChange={(e) => setTreeQuery(e.target.value)}
              placeholder="설정 항목 검색…"
              aria-label="설정 항목 검색"
              className="w-full rounded-lg bg-[#111113] border border-white/[0.08] pl-8 pr-7 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]/60"
            />
            {treeQuery && (
              <button
                type="button"
                aria-label="검색어 지우기"
                onClick={() => setTreeQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#636366] hover:text-[#F5F5F7]"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => selectSection('all')}
            aria-current={activeSection === 'all' ? 'page' : undefined}
            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium transition ${
              activeSection === 'all'
                ? 'bg-[#0A84FF]/18 text-[#64D2FF] border border-[#0A84FF]/35'
                : 'text-[#AEAEB2] hover:text-[#F5F5F7] hover:bg-white/[0.05] border border-transparent'
            }`}
          >
            <span className="inline-flex items-center gap-2">
              <ListFilter className="w-3.5 h-3.5" />
              전체 한눈에 보기
            </span>
            <span className="text-[10px] text-[#636366] tabular-nums">
              {SETTINGS_TREE_GROUPS.reduce((sum, g) => sum + g.items.length, 0)}
            </span>
          </button>

          <nav aria-label="설정 세부 메뉴" className="space-y-2">
            {filteredTree.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-[11px] text-[#636366]">
                일치하는 설정 항목이 없습니다.
              </div>
            ) : (
              filteredTree.map((group) => {
                const isCollapsed = !treeQuery.trim() && collapsedGroups[group.id]
                return (
                  <div key={group.id} className="space-y-1">
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleTreeGroup(group.id)}
                      className="w-full flex items-center justify-between px-2 py-1 rounded-md text-[11px] font-semibold text-[#8E8E93] hover:text-[#D1D1D6] hover:bg-white/[0.04] transition"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        {isCollapsed ? (
                          <ChevronRight className="w-3 h-3 text-[#636366]" />
                        ) : (
                          <ChevronDown className="w-3 h-3 text-[#636366]" />
                        )}
                        {group.label}
                      </span>
                      <span className="text-[10px] text-[#636366] tabular-nums">
                        {group.items.length}
                      </span>
                    </button>
                    {!isCollapsed && (
                      <div className="ml-2.5 pl-2.5 border-l border-white/[0.07] space-y-0.5">
                        {group.items.map((item) => {
                          const isActive = activeSection === item.id
                          const showDot =
                            (item.id === 'ai' && hasFaceThresholdChanges) ||
                            (item.id === 'das' && storages.length === 0)
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => selectSection(item.id)}
                              aria-current={isActive ? 'page' : undefined}
                              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs transition text-left ${
                                isActive
                                  ? 'bg-[#0A84FF]/18 text-[#F5F5F7] font-medium border border-[#0A84FF]/35'
                                  : 'text-[#AEAEB2] hover:text-[#F5F5F7] hover:bg-white/[0.05] border border-transparent'
                              }`}
                            >
                              <span className="inline-flex items-center gap-2 min-w-0 truncate">
                                <span className={isActive ? 'text-[#64D2FF]' : 'text-[#8E8E93]'}>
                                  {renderSectionIcon(item.id)}
                                </span>
                                <span className="truncate">{item.label}</span>
                              </span>
                              {item.id === 'das' ? (
                                <span className="text-[10px] text-[#8E8E93] tabular-nums shrink-0">
                                  {storages.length}
                                </span>
                              ) : showDot ? (
                                <span className="w-1.5 h-1.5 rounded-full bg-[#0A84FF] shrink-0" />
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </nav>
        </aside>

        {/* Settings Active Content Pane */}
        <div className="flex-1 min-w-0 w-full space-y-6">
      {/* 1. DAS Storages */}
      {showSection('das') && (
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-[#98989D] uppercase tracking-wider">
            DAS 사진 라이브러리 (원본 읽기 전용)
          </h2>
          <button
            onClick={async () => {
              try {
                await api.refreshStorages()
                onReloadAll()
                onNotify('마운트 상태를 새로고침했습니다.')
              } catch (e) {
                onNotify(e instanceof Error ? e.message : '마운트 상태 확인 실패')
              }
            }}
            className="inline-flex items-center gap-1 text-xs text-[#0A84FF] hover:underline"
          >
            <RefreshCw className="w-3 h-3" />
            마운트 확인
          </button>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] divide-y divide-white/[0.06] overflow-hidden">
          {storages.length === 0 ? (
            <div className="p-5 text-xs text-[#636366] text-center">
              등록된 DAS 경로가 없습니다. 아래에서 최상단 사진 폴더를 추가해 주세요.
            </div>
          ) : (
            storages.map((st) => (
              <div
                key={st.id}
                className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        st.status === 'online' ? 'bg-[#30D158]' : 'bg-[#636366]'
                      }`}
                    />
                    <span className="font-semibold text-[13px] text-[#F5F5F7]">{st.name}</span>
                    <span className="text-[11px] text-[#636366]">
                      {st.status === 'online' ? '연결됨' : '오프라인'}
                    </span>
                  </div>
                  <div className="text-xs font-mono text-[#98989D] truncate">{st.root_abs_path}</div>
                  <div className="text-[11px] text-[#636366] tabular-nums">
                    {st.item_count.toLocaleString()}항목 (RAW {st.raw_count.toLocaleString()}) ·{' '}
                    {formatBytes(st.total_bytes)} · 썸네일:{' '}
                    {st.thumb_location === 'das' ? 'DAS' : '로컬 SSD'}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px]">
                    <span className="text-[#98989D]">모바일 백업 기준 폴더:</span>
                    {st.mobile_backup_base_rel_path ? (
                      <span className="font-mono text-[#64D2FF] bg-[#0A84FF]/12 border border-[#0A84FF]/25 px-1.5 py-0.5 rounded">
                        {st.mobile_backup_base_rel_path}
                      </span>
                    ) : (
                      <span className="text-[#636366]">미지정</span>
                    )}
                    <button
                      type="button"
                      disabled={st.status !== 'online'}
                      onClick={() => setPickerTarget({ type: 'mobile_backup_base', storage: st })}
                      className="px-2 py-0.5 rounded bg-white/[0.07] hover:bg-white/[0.13] text-[#E5E5EA] disabled:opacity-40"
                    >
                      {st.mobile_backup_base_rel_path ? '기준 폴더 변경' : '기준 폴더 선택'}
                    </button>
                    {st.mobile_backup_base_rel_path && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await api.updateStorage(st.id, { mobile_backup_base_rel_path: '' })
                            onReloadAll()
                            onNotify(`'${st.name}' 모바일 백업 기준 폴더 지정을 해제했습니다.`)
                          } catch (e) {
                            onNotify(e instanceof Error ? e.message : '기준 폴더 해제 실패')
                          }
                        }}
                        className="px-1.5 py-0.5 rounded text-[#98989D] hover:text-[#FF453A] hover:bg-white/[0.06]"
                      >
                        해제
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={async () => {
                      try {
                        await api.startIndexer(st.id, 'incremental')
                        onNotify(`'${st.name}' 증분 스캔을 시작했습니다.`)
                      } catch (e) {
                        onNotify(e instanceof Error ? e.message : '스캔 시작 실패')
                      }
                    }}
                    className="px-2.5 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-xs text-[#E5E5EA]"
                  >
                    스캔
                  </button>
                  {st.status === 'online' && (
                    <button
                      onClick={async () => {
                        try {
                          const res = await api.safeEject(true, st.id)
                          onNotify(res.message || `'${st.name}' 안전 분리 완료`)
                          onReloadAll()
                        } catch (e) {
                          onNotify(e instanceof Error ? e.message : '추출 실패')
                        }
                      }}
                      className="px-2.5 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-xs text-[#E5E5EA]"
                    >
                      추출
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      try {
                        await api.updateStorage(st.id, {
                          thumb_location: st.thumb_location === 'local' ? 'das' : 'local',
                        })
                        onReloadAll()
                      } catch (e) {
                        onNotify(e instanceof Error ? e.message : '썸네일 위치 변경 실패')
                      }
                    }}
                    className="px-2.5 py-1 rounded-md bg-white/[0.07] hover:bg-white/[0.12] text-xs text-[#98989D]"
                  >
                    썸네일→{st.thumb_location === 'local' ? 'DAS' : '로컬'}
                  </button>
                  <button
                    type="button"
                    disabled={deletingStorageId === st.id}
                    title="저장소 등록 해제"
                    aria-label={`${st.name} 등록 해제`}
                    onClick={async () => {
                      const ok = await confirmAction({
                        title: '저장소 등록 해제',
                        message: `'${st.name}' 등록을 해제할까요?\n원본 파일은 삭제되지 않고 유지됩니다.`,
                        confirmLabel: '등록 해제',
                        destructive: true,
                      })
                      if (!ok) return
                      setDeletingStorageId(st.id)
                      try {
                        await api.deleteStorage(st.id)
                        onNotify(`'${st.name}' 등록을 해제했습니다.`)
                        onReloadAll()
                      } catch (e) {
                        onNotify(e instanceof Error ? e.message : `'${st.name}' 등록 해제에 실패했습니다.`)
                      } finally {
                        setDeletingStorageId(null)
                      }
                    }}
                    className="p-1.5 rounded-md hover:bg-white/[0.08] text-[#636366] hover:text-[#FF453A] disabled:opacity-40"
                  >
                    {deletingStorageId === st.id ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>
            ))
          )}

          {/* Add Storage Row */}
          <div className="p-4 bg-[#161619] space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              <input
                value={newStorageName}
                onChange={(e) => setNewStorageName(e.target.value)}
                placeholder={
                  newStoragePaths.length > 1
                    ? '공통 접두 이름 (비워두면 폴더명 사용)'
                    : '표시 이름 (예: 메인 DAS)'
                }
                className="rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366]"
              />
              <div className="md:col-span-2 flex gap-2">
                <input
                  value={
                    newStoragePaths.length > 1
                      ? `${newStoragePaths.length}개 폴더 선택됨`
                      : newStoragePath
                  }
                  readOnly={newStoragePaths.length > 1}
                  onChange={(e) => {
                    setNewStoragePaths([])
                    setNewStoragePath(e.target.value)
                  }}
                  placeholder="/Volumes/MyDAS/Photos"
                  className="flex-1 rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-1.5 text-xs font-mono text-[#F5F5F7] placeholder:text-[#636366]"
                />
                <button
                  onClick={() => setPickerTarget('new_storage')}
                  className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-xs text-[#E5E5EA] inline-flex items-center gap-1.5 shrink-0"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  선택
                </button>
              </div>
            </div>
            {newStoragePaths.length > 1 && (
              <div className="flex flex-wrap gap-1.5 items-center pt-0.5">
                {newStoragePaths.map((p) => (
                  <span
                    key={p}
                    title={p}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-[#0A84FF]/15 border border-[#0A84FF]/30 text-[11px] text-[#E5E5EA]"
                  >
                    <span className="max-w-[200px] truncate font-mono">{p}</span>
                    <button
                      type="button"
                      onClick={() => {
                        const next = newStoragePaths.filter((x) => x !== p)
                        if (next.length === 1) {
                          setNewStoragePaths([])
                          setNewStoragePath(next[0])
                        } else {
                          setNewStoragePaths(next)
                        }
                      }}
                      className="p-0.5 rounded hover:bg-white/10 text-[#98989D] hover:text-white"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  onClick={() => setNewStoragePaths([])}
                  className="text-[11px] text-[#98989D] hover:text-white px-1.5"
                >
                  초기화
                </button>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[#98989D]">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-1.5">
                  썸네일:
                  <select
                    value={newStorageThumbLoc}
                    onChange={(e) => setNewStorageThumbLoc(e.target.value as 'local' | 'das')}
                    className="rounded-md bg-[#111113] border border-white/[0.09] px-2 py-1 text-xs text-[#F5F5F7]"
                  >
                    <option value="local">Mac 로컬 SSD</option>
                    <option value="das">DAS 내부</option>
                  </select>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newStorageAutoSync}
                    onChange={(e) => setNewStorageAutoSync(e.target.checked)}
                    className="accent-[#0A84FF]"
                  />
                  연결 시 자동 업데이트
                </label>
              </div>
              <button
                onClick={handleAddStorage}
                className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium"
              >
                <Plus className="w-3.5 h-3.5" />
                {newStoragePaths.length > 1
                  ? `${newStoragePaths.length}개 일괄 추가 및 스캔`
                  : '추가 및 스캔'}
              </button>
            </div>
          </div>
        </div>
      </section>
      )}

      {/* 2. Storage Tiers & DB Backup */}
      {showSection('paths') && (
      <section className="space-y-3">
        <h2 className="text-xs font-semibold text-[#98989D] uppercase tracking-wider">
          3계층 저장 경로 · 백업
        </h2>
        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] divide-y divide-white/[0.06] text-xs">
          <div className="p-4 flex items-start justify-between gap-4 bg-[#141417]/60">
            <div className="space-y-1">
              <div className="font-medium text-[#F5F5F7]">
                엄격한 DAS 읽기 전용 모드 (DAS 쓰기 · 삭제 0건)
              </div>
              <p className="text-[#98989D] leading-relaxed">
                활성화하면 썸네일 · 고해상도 프리뷰 캐시 · DB 백업을 포함한 모든 기록을 Mac 로컬 SSD에만 저장하여 외장 DAS에 어떠한 파일도 쓰지 않습니다.
              </p>
            </div>
            <label className="inline-flex items-center gap-2 shrink-0 cursor-pointer pt-0.5">
              <input
                type="checkbox"
                checked={Boolean(runtime.strict_das_readonly)}
                onChange={(e) =>
                  setRuntime({ ...runtime, strict_das_readonly: e.target.checked })
                }
                className="accent-[#30D158] w-4 h-4"
              />
              <span className={runtime.strict_das_readonly ? 'text-[#30D158] font-medium' : 'text-[#98989D]'}>
                {runtime.strict_das_readonly ? '켜짐' : '꺼짐'}
              </span>
            </label>
          </div>

          <div className="p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-[#F5F5F7]">
                코어 DB 경로 ({formatBytes(settings.stats.db_size_bytes)})
              </span>
              <select
                value={dbSwitchMode}
                onChange={(e) => setDbSwitchMode(e.target.value as 'migrate' | 'connect' | 'create')}
                className="rounded-md bg-[#111113] border border-white/[0.09] px-2 py-1 text-[#E5E5EA]"
              >
                <option value="migrate">복사 후 전환</option>
                <option value="connect">기존 DB 연결</option>
                <option value="create">새 DB 초기화</option>
              </select>
            </div>
            <div className="flex gap-2">
              <input
                value={dbPathInput}
                onChange={(e) => setDbPathInput(e.target.value)}
                className="flex-1 rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-1.5 font-mono text-[#E5E5EA]"
              />
              <button
                onClick={() => setPickerTarget('db_dir')}
                className="px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA]"
              >
                폴더
              </button>
              <button
                onClick={handleDbSwitch}
                className="px-3 py-1.5 rounded-lg bg-white/[0.1] hover:bg-[#0A84FF] text-[#F5F5F7] font-medium transition"
              >
                적용
              </button>
            </div>
          </div>

          <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <div className="flex justify-between">
                <span className="text-[#98989D]">
                  로컬 썸네일 ({formatBytes(settings.stats.local_thumb_size_bytes)})
                </span>
                <button
                  onClick={async () => {
                    try {
                      const res = await api.clearCache('local_thumbs')
                      onNotify(`로컬 썸네일 ${res.removed_files}개를 정리했습니다.`)
                      onReloadAll()
                    } catch (e) {
                      onNotify(e instanceof Error ? e.message : '로컬 썸네일 정리 실패')
                    }
                  }}
                  className="text-[#FF453A] hover:underline"
                >
                  비우기
                </button>
              </div>
              <div className="flex gap-1.5">
                <input
                  value={bootstrap.local_thumb_dir}
                  onChange={(e) => setBootstrap({ ...bootstrap, local_thumb_dir: e.target.value })}
                  className="flex-1 rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 font-mono text-[#E5E5EA]"
                />
                <button
                  onClick={() => setPickerTarget('local_thumb')}
                  className="px-2.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA]"
                >
                  선택
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex justify-between">
                <span className="text-[#98989D]">
                  프리뷰 캐시 ({formatBytes(settings.stats.local_preview_size_bytes)})
                </span>
                <button
                  onClick={async () => {
                    try {
                      const res = await api.clearCache('previews')
                      onNotify(`프리뷰 캐시 ${res.removed_files}개를 비웠습니다.`)
                      onReloadAll()
                    } catch (e) {
                      onNotify(e instanceof Error ? e.message : '프리뷰 캐시 정리 실패')
                    }
                  }}
                  className="text-[#FF453A] hover:underline"
                >
                  비우기
                </button>
              </div>
              <div className="flex gap-1.5">
                <input
                  value={bootstrap.local_preview_dir}
                  onChange={(e) => setBootstrap({ ...bootstrap, local_preview_dir: e.target.value })}
                  className="flex-1 rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 font-mono text-[#E5E5EA]"
                />
                <button
                  onClick={() => setPickerTarget('local_preview')}
                  className="px-2.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#E5E5EA]"
                >
                  선택
                </button>
              </div>
            </div>
          </div>

          <div className="p-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-[#98989D]">기본 RAW 프리뷰 위치</span>
              <select
                value={runtime.default_preview_location}
                onChange={(e) =>
                  setRuntime({
                    ...runtime,
                    default_preview_location: e.target.value as 'das' | 'local',
                  })
                }
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              >
                <option value="das">각 DAS 내부 (.dasfolio_cache/)</option>
                <option value="local">Mac 로컬 SSD</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">프리뷰 캐시 상한 (GB)</span>
              <input
                type="number"
                min={1}
                max={500}
                value={runtime.preview_cache_max_gb}
                onChange={(e) =>
                  setRuntime({ ...runtime, preview_cache_max_gb: Number(e.target.value) })
                }
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              />
            </label>
            <div className="space-y-1">
              <span className="text-[#98989D]">DAS 자동 백업</span>
              <div className="flex items-center gap-2 pt-1 text-[#E5E5EA]">
                <input
                  type="checkbox"
                  checked={runtime.auto_backup_to_das}
                  onChange={(e) => setRuntime({ ...runtime, auto_backup_to_das: e.target.checked })}
                  className="accent-[#0A84FF]"
                />
                <span>최근</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={runtime.backup_keep_count}
                  onChange={(e) =>
                    setRuntime({ ...runtime, backup_keep_count: Number(e.target.value) })
                  }
                  className="w-14 rounded-md bg-[#111113] border border-white/[0.09] px-2 py-0.5 text-center"
                />
                <span>개 보관</span>
              </div>
            </div>
          </div>

          <div className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="text-[#E5E5EA] font-medium">전체 DB 백업 · 복원</span>
                <p className="text-[11px] text-[#98989D] mt-0.5">
                  앨범 · 인물 · 태그 · 설정이 담긴 단일 <span className="font-mono">.db</span> 파일을 원하는 폴더로 내보내거나, 포맷 후 새로 설치한 Mac에서도 바로 불러와 복원할 수 있습니다.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={exportingBackup || restoringBackup}
                  onClick={() => setPickerTarget('backup_export_dir')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 border border-[#0A84FF]/35 text-[#64B5FF] disabled:opacity-40 font-medium transition"
                >
                  <Download className="w-3.5 h-3.5" />
                  {exportingBackup ? '내보내는 중…' : '백업 파일로 내보내기 (.db)'}
                </button>
                <button
                  type="button"
                  disabled={exportingBackup || restoringBackup}
                  onClick={() => setPickerTarget('backup_restore_file')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[#F5F5F7] disabled:opacity-40 font-medium transition"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {restoringBackup ? '복원 중…' : '백업 파일에서 복원'}
                </button>
                <button
                  type="button"
                  disabled={exportingBackup || restoringBackup}
                  onClick={async () => {
                    try {
                      const res = await api.triggerBackup()
                      await loadBackups()
                      onNotify(
                        res.created.length > 0
                          ? `DAS 백업 ${res.created.length}건을 생성했습니다.`
                          : '연결된 DAS가 없습니다.',
                      )
                    } catch (e) {
                      onNotify(e instanceof Error ? e.message : '백업 생성 실패')
                    }
                  }}
                  className="px-2.5 py-1.5 rounded-md bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-40 text-[#E5E5EA] transition"
                >
                  DAS 지금 백업
                </button>
              </div>
            </div>
            {lastExportedBackup && (
              <div className="flex items-center justify-between gap-2 py-2 px-3 rounded-lg bg-[#30D158]/10 border border-[#30D158]/25 text-[11px] text-[#30D158]">
                <span className="truncate font-mono">
                  저장 완료: {lastExportedBackup.path} ({formatBytes(lastExportedBackup.size_bytes)})
                </span>
              </div>
            )}
            <div className="pt-1 space-y-1.5">
              <div className="text-[11px] text-[#98989D]">DAS 스냅샷 백업 목록</div>
              {backups.length === 0 ? (
                <div className="text-[#636366]">보관된 DAS 백업이 없습니다.</div>
              ) : (
                <div className="space-y-1">
                  {backups.slice(0, 5).map((b) => (
                    <div
                      key={b.path}
                      className="flex items-center justify-between py-1.5 px-2.5 rounded-lg bg-[#141417]"
                    >
                      <span className="truncate text-[#E5E5EA]">
                        {b.storage_name} · <span className="font-mono text-[#98989D]">{b.filename}</span>{' '}
                        <span className="text-[#636366]">({formatBytes(b.size_bytes)})</span>
                      </span>
                      <button
                        type="button"
                        disabled={restoringBackup}
                        onClick={async () => {
                          const ok = await confirmAction({
                            title: '백업 복원',
                            message: `이 백업(${b.filename})으로 복원할까요?`,
                            confirmLabel: '복원',
                            destructive: true,
                          })
                          if (!ok) return
                          setRestoringBackup(true)
                          try {
                            await api.restoreBackup(b.path)
                            onReloadAll()
                            onNotify('백업에서 복원했습니다.')
                          } catch (e) {
                            onNotify(e instanceof Error ? e.message : '백업 복원에 실패했습니다.')
                          } finally {
                            setRestoringBackup(false)
                          }
                        }}
                        className="inline-flex items-center gap-1 text-[#0A84FF] hover:underline disabled:opacity-40 shrink-0"
                      >
                        <RotateCcw className="w-3 h-3" />
                        복원
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
      )}

      {/* 3. Indexing & DAS Policies */}
      {showSection('indexing') && (
      <section className="space-y-3">
        <h2 className="text-xs font-semibold text-[#98989D] uppercase tracking-wider">
          인덱싱 · 날짜 · GPS 정책
        </h2>
        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4 space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-[#98989D]">새 파일 자동 확인 주기</span>
              <select value={runtime.album_scan_hours ?? 24}
                onChange={(e) => setRuntime({ ...runtime, album_scan_hours: Number(e.target.value) })}
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]">
                {[0, 1, 6, 12, 24, 48, 168].map(h => (
                  <option key={h} value={h}>{h === 0 ? '끄기' : h === 24 ? '하루 한 번' : h === 48 ? '이틀에 한 번' : h === 168 ? '일주일에 한 번' : h + '시간마다'}</option>
                ))}
              </select>
              <span className="block text-[11px] text-[#98989D]">서버 실행 중 연동 앨범·스마트 필터가 사용하는 온라인 저장소를 증분 검사합니다. 저장소의 자동 동기화가 켜져 있어야 합니다.</span>
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">DAS 연결 시 동작</span>
              <select
                value={runtime.on_das_connect}
                onChange={(e) =>
                  setRuntime({
                    ...runtime,
                    on_das_connect: e.target.value as 'auto_sync' | 'notify_only' | 'manual',
                  })
                }
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              >
                <option value="auto_sync">자동 증분 업데이트</option>
                <option value="notify_only">알림만 표시</option>
                <option value="manual">수동</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">동시 워커 수 (1–8)</span>
              <input
                type="number"
                min={1}
                max={8}
                value={runtime.indexer_workers}
                onChange={(e) => setRuntime({ ...runtime, indexer_workers: Number(e.target.value) })}
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">배치 커밋 크기</span>
              <input
                type="number"
                min={10}
                max={200}
                value={runtime.indexer_batch_size}
                onChange={(e) =>
                  setRuntime({ ...runtime, indexer_batch_size: Number(e.target.value) })
                }
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[#D1D1D6]">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={runtime.low_power_mode}
                onChange={(e) => setRuntime({ ...runtime, low_power_mode: e.target.checked })}
                className="accent-[#0A84FF]"
              />
              저부하 모드 (발열 · 배터리 절약)
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={runtime.stack_raw_jpg_default}
                onChange={(e) => setRuntime({ ...runtime, stack_raw_jpg_default: e.target.checked })}
                className="accent-[#0A84FF]"
              />
              RAW+JPG 쌍 기본 묶기
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={runtime.date_fallback_filename}
                onChange={(e) => setRuntime({ ...runtime, date_fallback_filename: e.target.checked })}
                className="accent-[#0A84FF]"
              />
              EXIF 누락 시 파일명/폴더명 날짜 추정
            </label>
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={runtime.gps_time_interpolation_enabled}
                onChange={(e) =>
                  setRuntime({ ...runtime, gps_time_interpolation_enabled: e.target.checked })
                }
                className="accent-[#0A84FF]"
              />
              <span>근접 시간 GPS 보간 (±</span>
              <input
                type="number"
                step={0.5}
                min={0.5}
                max={24}
                value={runtime.gps_time_interpolation_hours}
                onChange={(e) =>
                  setRuntime({ ...runtime, gps_time_interpolation_hours: Number(e.target.value) })
                }
                className="w-12 rounded bg-[#111113] border border-white/[0.09] px-1 py-0.5 text-center"
              />
              <span>시간)</span>
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[#98989D]">제외 패턴 (쉼표 구분)</label>
            <input
              value={excludeText}
              onChange={(e) => setExcludeText(e.target.value)}
              className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-1.5 font-mono text-[#E5E5EA]"
            />
          </div>
        </div>
      </section>
      )}

      {/* 3.5. Folder-Name Inherited Auto-Tag Rules */}
      {showSection('auto-tags') && (
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-[#98989D] uppercase tracking-wider">
            폴더명 자동 태그 규칙 (상위 폴더 상속)
          </h2>
          <button
            disabled={applyingFolderRules}
            onClick={handleSaveAndApplyFolderRules}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 disabled:opacity-45 text-[#409CFF] text-xs font-medium transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${applyingFolderRules ? 'animate-spin' : ''}`} />
            {applyingFolderRules ? '적용 중...' : '규칙 저장 & 기존 사진 즉시 적용'}
          </button>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4 space-y-3.5 text-xs">
          <p className="text-[#98989D] leading-relaxed">
            상위 폴더 경로에 지정한 키워드가 포함되어 있으면 모든 하위 폴더의 사진에 자동으로 태그를 부여합니다.
            <span className="text-[#636366] ml-1.5">
              예: <code className="text-[#D1D1D6]">스냅사진</code> 등록 시{' '}
              <code className="text-[#D1D1D6]">…/스냅사진/2025_제주/</code> 하위 전체에{' '}
              <span className="text-[#30D158]">#스냅사진</span> 태그 자동 추가
            </span>
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <input
              value={newRuleKeyword}
              onChange={(e) => setNewRuleKeyword(e.target.value)}
              onKeyDown={(e) => !e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === 'Enter' && handleAddFolderRule()}
              placeholder="폴더명 키워드 (예: 스냅사진)"
              className="sm:col-span-4 rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-1.5 text-[#F5F5F7] placeholder:text-[#636366]"
            />
            <input
              value={newRuleTagName}
              onChange={(e) => setNewRuleTagName(e.target.value)}
              onKeyDown={(e) => !e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === 'Enter' && handleAddFolderRule()}
              placeholder="부여할 태그명 (비우면 키워드와 동일)"
              className="sm:col-span-4 rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-1.5 text-[#F5F5F7] placeholder:text-[#636366]"
            />
            <select
              value={newRuleMatchMode}
              onChange={(e) => setNewRuleMatchMode(e.target.value as 'contains' | 'exact')}
              className="sm:col-span-2 rounded-lg bg-[#111113] border border-white/[0.09] px-2 py-1.5 text-[#E5E5EA]"
            >
              <option value="contains">폴더명 포함</option>
              <option value="exact">정확히 일치</option>
            </select>
            <button
              onClick={handleAddFolderRule}
              className="sm:col-span-2 inline-flex items-center justify-center gap-1 rounded-lg bg-white/[0.09] hover:bg-white/[0.15] text-[#F5F5F7] font-medium px-3 py-1.5 transition"
            >
              <Plus className="w-3.5 h-3.5" />
              추가
            </button>
          </div>

          {(runtime.folder_tag_rules || []).length === 0 ? (
            <div className="rounded-lg border border-dashed border-white/[0.08] py-4 text-center text-[#636366]">
              등록된 폴더명 자동 태그 규칙이 없습니다. 위에서 키워드를 추가해 보세요.
            </div>
          ) : (
            <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.07] bg-[#141417] overflow-hidden">
              {(runtime.folder_tag_rules || []).map((rule, idx) => (
                <div
                  key={`${rule.keyword}-${rule.tag_name}-${idx}`}
                  className="px-3 py-2 flex items-center justify-between gap-3"
                >
                  <label className="flex items-center gap-2.5 min-w-0 cursor-pointer flex-1">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(e) => {
                        const next = [...(runtime.folder_tag_rules || [])]
                        next[idx] = { ...rule, enabled: e.target.checked }
                        setRuntime({ ...runtime, folder_tag_rules: next })
                      }}
                      className="accent-[#0A84FF]"
                    />
                    <span className={rule.enabled ? 'text-[#E5E5EA] truncate' : 'text-[#636366] line-through truncate'}>
                      상위 폴더에{' '}
                      <span className="font-mono text-[#F5F5F7]">"{rule.keyword}"</span>{' '}
                      {rule.match_mode === 'exact' ? '정확히 일치' : '포함'}
                    </span>
                    <span className="text-[#636366]">→</span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#30D158]/15 text-[#30D158] font-medium shrink-0">
                      <Tag className="w-3 h-3" />
                      {rule.tag_name || rule.keyword}
                    </span>
                  </label>
                  <button
                    onClick={() => {
                      const next = (runtime.folder_tag_rules || []).filter((_, i) => i !== idx)
                      setRuntime({ ...runtime, folder_tag_rules: next })
                    }}
                    className="p-1 rounded hover:bg-white/[0.08] text-[#636366] hover:text-[#FF453A] transition"
                    title="규칙 삭제"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
      )}

      {/* 4. AI Models & Thresholds */}
      {showSection('ai') && (
      <section className="space-y-3">
        <h2 className="text-xs font-semibold text-[#98989D] uppercase tracking-wider">
          로컬 AI 모델 · 임계값
        </h2>
        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4 space-y-4 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="flex items-center justify-between text-[#E5E5EA]">
                <span className="inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={runtime.ai_feature_tags_enabled}
                    onChange={(e) =>
                      setRuntime({ ...runtime, ai_feature_tags_enabled: e.target.checked })
                    }
                    className="accent-[#0A84FF]"
                  />
                  AI 피처 자동 태그 최소 신뢰도
                </span>
                <span className="font-mono text-[#98989D]">
                  {(runtime.ai_feature_confidence_threshold * 100).toFixed(0)}%
                </span>
              </label>
              <input
                type="range"
                min={0.5}
                max={0.95}
                step={0.01}
                value={runtime.ai_feature_confidence_threshold}
                onChange={(e) =>
                  setRuntime({
                    ...runtime,
                    ai_feature_confidence_threshold: Number(e.target.value),
                  })
                }
                className="w-full"
              />
            </div>

            <div className="space-y-1.5">
              <label className="flex items-center justify-between text-[#E5E5EA]">
                <span className="inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={runtime.ai_geoclip_enabled}
                    onChange={(e) =>
                      setRuntime({ ...runtime, ai_geoclip_enabled: e.target.checked })
                    }
                    className="accent-[#0A84FF]"
                  />
                  AI 위치 추정 최소 신뢰도 (GeoCLIP)
                </span>
                <span className="font-mono text-[#98989D]">
                  {(runtime.ai_geoclip_confidence_threshold * 100).toFixed(0)}%
                </span>
              </label>
              <input
                type="range"
                min={0.6}
                max={0.98}
                step={0.01}
                value={runtime.ai_geoclip_confidence_threshold}
                onChange={(e) =>
                  setRuntime({
                    ...runtime,
                    ai_geoclip_confidence_threshold: Number(e.target.value),
                  })
                }
                className="w-full"
              />
              <p className="text-[10.5px] text-[#636366]">
                1순위 EXIF → 2순위 시간보간 → 3순위 폴더 위치(폴더명·폴더 GPS 합의) 후에도 위치가 없는 사진만 엄격한 기준+다수결 합의로 추정합니다. 기준 미달은 빈 값으로 유지됩니다.
              </p>
            </div>

            <div className="space-y-1.5">
              <div className="flex justify-between text-[#E5E5EA]">
                <span>Face Re-ID 자동 확정 유사도</span>
                <span className="font-mono text-[#98989D]">
                  {runtime.face_reid_auto_threshold.toFixed(2)}
                </span>
              </div>
              <input
                type="range"
                min={0.5}
                max={0.9}
                step={0.01}
                value={runtime.face_reid_auto_threshold}
                onChange={(e) =>
                  setRuntime({ ...runtime, face_reid_auto_threshold: Number(e.target.value) })
                }
                className="w-full"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex justify-between text-[#E5E5EA]">
                <span>Face Re-ID 2위 후보 최소 마진</span>
                <span className="font-mono text-[#98989D]">
                  {runtime.face_reid_margin_threshold.toFixed(2)}
                </span>
              </div>
              <input
                type="range"
                min={0.02}
                max={0.25}
                step={0.01}
                value={runtime.face_reid_margin_threshold}
                onChange={(e) =>
                  setRuntime({ ...runtime, face_reid_margin_threshold: Number(e.target.value) })
                }
                className="w-full"
              />
            </div>
          </div>

          {/* Opt-in Pet (Cat/Dog) Detection & Individual Re-ID */}
          <div className="rounded-xl border border-white/[0.08] bg-[#141417] p-3.5 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5">
                <div className="text-[#F5F5F7] font-semibold">
                  반려동물 인식 · 개체 Re-ID (선택 기능 · 기본 꺼짐)
                </div>
                <p className="text-[11px] text-[#8E8E93] leading-relaxed">
                  Apple Vision 내장 엔진으로 선택한 종(고양이·강아지)만 인식합니다. 새·야생동물·가축 등 다른 동물은 감지되지 않습니다.
                </p>
              </div>
              <div className="flex items-center gap-3 pt-0.5">
                <label className="inline-flex items-center gap-1.5 cursor-pointer text-[#F5F5F7]">
                  <input
                    type="checkbox"
                    checked={Boolean(runtime.pet_detect_cat)}
                    onChange={(e) =>
                      setRuntime({ ...runtime, pet_detect_cat: e.target.checked })
                    }
                    className="accent-[#FF9F0A] w-3.5 h-3.5"
                  />
                  <span>🐱 고양이 (Cat)</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer text-[#F5F5F7]">
                  <input
                    type="checkbox"
                    checked={Boolean(runtime.pet_detect_dog)}
                    onChange={(e) =>
                      setRuntime({ ...runtime, pet_detect_dog: e.target.checked })
                    }
                    className="accent-[#FF9F0A] w-3.5 h-3.5"
                  />
                  <span>🐶 강아지 (Dog)</span>
                </label>
              </div>
            </div>

            {(runtime.pet_detect_cat || runtime.pet_detect_dog) && (
              <div className="space-y-3 pt-2 border-t border-white/[0.06]">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  <div className="space-y-1">
                    <div className="flex justify-between text-[#E5E5EA]">
                      <span>배경 오탐 차단 · 최소 감지 신뢰도</span>
                      <span className="font-mono text-[#98989D]">
                        {Math.round((runtime.pet_min_det_confidence ?? 0.72) * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.5}
                      max={0.95}
                      step={0.01}
                      value={runtime.pet_min_det_confidence ?? 0.72}
                      onChange={(e) =>
                        setRuntime({ ...runtime, pet_min_det_confidence: Number(e.target.value) })
                      }
                      className="w-full"
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="flex justify-between text-[#E5E5EA]">
                      <span>원거리 길고양이/배경 제외 · 최소 크기</span>
                      <span className="font-mono text-[#98989D]">
                        {Math.round((runtime.pet_min_box_ratio ?? 0.08) * 100)}%
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {(
                        [
                          [0.04, '작게 (4%)'],
                          [0.08, '표준 (8%)'],
                          [0.14, '크게 (14%)'],
                        ] as const
                      ).map(([val, lbl]) => {
                        const active = Math.abs((runtime.pet_min_box_ratio ?? 0.08) - val) < 0.005
                        return (
                          <button
                            key={val}
                            type="button"
                            onClick={() => setRuntime({ ...runtime, pet_min_box_ratio: val })}
                            className={`flex-1 py-1 rounded-md border text-[11px] transition ${
                              active
                                ? 'border-[#FF9F0A]/60 bg-[#FF9F0A]/15 text-[#FFD60A] font-medium'
                                : 'border-white/[0.08] bg-[#1B1B1F] text-[#98989D] hover:text-white'
                            }`}
                          >
                            {lbl}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label className="inline-flex items-center gap-2 cursor-pointer text-[#E5E5EA]">
                    <input
                      type="checkbox"
                      checked={Boolean(runtime.pet_auto_confirm_enabled)}
                      onChange={(e) =>
                        setRuntime({ ...runtime, pet_auto_confirm_enabled: e.target.checked })
                      }
                      className="accent-[#FF9F0A]"
                    />
                    <span>고신뢰 자동 확정 허용 (끄면 안전하게 「확인 필요」 큐로 먼저 제안)</span>
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="space-y-1">
                    <div className="flex justify-between text-[#D1D1D6] text-[11px]">
                      <span>검토 제안 유사도</span>
                      <span className="font-mono text-[#98989D]">
                        {(runtime.pet_reid_review_threshold ?? 0.66).toFixed(2)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.45}
                      max={0.9}
                      step={0.01}
                      value={runtime.pet_reid_review_threshold ?? 0.66}
                      onChange={(e) =>
                        setRuntime({ ...runtime, pet_reid_review_threshold: Number(e.target.value) })
                      }
                      className="w-full"
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="flex justify-between text-[#D1D1D6] text-[11px]">
                      <span>자동 확정 유사도</span>
                      <span className="font-mono text-[#98989D]">
                        {(runtime.pet_reid_auto_threshold ?? 0.84).toFixed(2)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.6}
                      max={0.96}
                      step={0.01}
                      value={runtime.pet_reid_auto_threshold ?? 0.84}
                      onChange={(e) =>
                        setRuntime({ ...runtime, pet_reid_auto_threshold: Number(e.target.value) })
                      }
                      className="w-full"
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="flex justify-between text-[#D1D1D6] text-[11px]">
                      <span>2위 후보 최소 마진</span>
                      <span className="font-mono text-[#98989D]">
                        {(runtime.pet_reid_margin_threshold ?? 0.08).toFixed(2)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.02}
                      max={0.25}
                      step={0.01}
                      value={runtime.pet_reid_margin_threshold ?? 0.08}
                      onChange={(e) =>
                        setRuntime({ ...runtime, pet_reid_margin_threshold: Number(e.target.value) })
                      }
                      className="w-full"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void saveRuntimeAndRunPet(false)}
                    disabled={petStarting || savingRuntime}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FF9F0A]/15 hover:bg-[#FF9F0A]/25 border border-[#FF9F0A]/40 text-[#FFD60A] text-[11px] font-medium disabled:opacity-50 transition"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {petStarting ? '반려동물 분석 시작 중…' : '저장 후 반려동물 분석 시작'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void saveRuntimeAndRunPet(true)}
                    disabled={petStarting || savingRuntime}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.09] text-[#D1D1D6] text-[11px] disabled:opacity-50 transition"
                    title="감지 신뢰도나 최소 크기를 낮춘 경우 기존 사진을 다시 스캔합니다."
                  >
                    전체 재스캔
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-[#8E8E93]">
              임계값 변경 후 저장하면 다음 AI 분석부터 적용되며, 아래 버튼으로 기존 사진에 바로 반영할 수 있습니다.
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={runFolderGeoNow}
                disabled={folderGeoRunning || savingRuntime}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#30D158]/15 hover:bg-[#30D158]/25 border border-[#30D158]/35 text-[#30D158] text-[11px] font-medium disabled:opacity-50 transition"
                title="폴더명 지명 및 같은 폴더 내 EXIF GPS 다수결로 GPS 없는 사진의 위치를 먼저 채웁니다."
              >
                <FolderOpen className="w-3.5 h-3.5" />
                {folderGeoRunning ? '폴더 위치 분류 중…' : '폴더 기반 위치 먼저 채우기'}
              </button>
              <button
                type="button"
                onClick={() => saveRuntimeAndRunGeo(false)}
                disabled={geoStarting || savingRuntime}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#AF52DE]/15 hover:bg-[#AF52DE]/25 border border-[#AF52DE]/35 text-[#DA8FFF] text-[11px] font-medium disabled:opacity-50 transition"
                title="폴더 기반 분류 후에도 위치가 없는 사진만 엄격한 GeoCLIP + 폴더 합의로 추정합니다."
              >
                <MapPin className="w-3.5 h-3.5" />
                {geoStarting ? '위치 추정 시작 중…' : '나머지 사진 AI 위치 추정'}
              </button>
              <button
                type="button"
                onClick={clearAllAIGeoNow}
                disabled={clearingGeo || savingRuntime}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-[#FF453A]/20 border border-white/[0.08] hover:border-[#FF453A]/40 text-[#98989D] hover:text-[#FF6961] text-[11px] disabled:opacity-50 transition"
                title="GeoCLIP으로 추정된 위치만 모두 삭제합니다 (EXIF·시간·폴더 위치는 유지)."
              >
                <Trash2 className="w-3 h-3" />
                {clearingGeo ? '삭제 중…' : 'AI 추정 초기화'}
              </button>
              <button
                type="button"
                onClick={saveRuntimeAndRunReID}
                disabled={reidRunning || savingRuntime}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF]/15 hover:bg-[#0A84FF]/25 border border-[#0A84FF]/35 text-[#64D2FF] text-[11px] font-medium disabled:opacity-50 transition"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {reidRunning
                  ? 'Re-ID 재실행 중…'
                  : hasUnsavedRuntimeChanges
                    ? '저장 후 Re-ID 바로 재실행'
                    : 'Re-ID 바로 재실행'}
              </button>
            </div>
          </div>

          <AIModelManager
            onModelSwitched={onReloadAll}
            onOpenInstallProgress={onOpenInstallProgress}
            onNotify={onNotify}
          />
        </div>
      </section>
      )}

      {/* 5. Network & macOS App */}
      {showSection('network') && (
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-[#98989D] uppercase tracking-wider">
            네트워크 · 앱 실행 · Finder
          </h2>
          <button
            onClick={saveBootstrap}
            className="text-xs text-[#0A84FF] hover:underline font-medium"
          >
            시스템 설정 적용
          </button>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] p-4 space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="space-y-1">
              <span className="text-[#98989D]">바인딩 호스트</span>
              <select
                value={bootstrap.host}
                onChange={(e) => setBootstrap({ ...bootstrap, host: e.target.value })}
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              >
                <option value="127.0.0.1">127.0.0.1 (로컬 전용)</option>
                <option value="0.0.0.0">0.0.0.0 (LAN / 외부 확장)</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">포트</span>
              <input
                type="number"
                value={bootstrap.port}
                onChange={(e) => setBootstrap({ ...bootstrap, port: Number(e.target.value) })}
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[#98989D]">Dasfolio.app 창 모드</span>
              <select
                value={bootstrap.app_window_mode}
                onChange={(e) =>
                  setBootstrap({
                    ...bootstrap,
                    app_window_mode: e.target.value as 'browser' | 'webview',
                  })
                }
                className="w-full rounded-lg bg-[#111113] border border-white/[0.09] px-2.5 py-1.5 text-[#F5F5F7]"
              >
                <option value="browser">기본 브라우저</option>
                <option value="webview">전용 macOS 앱 창 (WKWebView)</option>
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-5 text-[#D1D1D6]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={bootstrap.auto_open_browser}
                onChange={(e) =>
                  setBootstrap({ ...bootstrap, auto_open_browser: e.target.checked })
                }
                className="accent-[#0A84FF]"
              />
              앱 실행 시 화면 자동 열기
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={runtime.finder_integration_enabled}
                onChange={(e) =>
                  setRuntime({ ...runtime, finder_integration_enabled: e.target.checked })
                }
                className="accent-[#0A84FF]"
              />
              Finder 경로 열기 허용
            </label>
            <label className="inline-flex items-center gap-2">
              인증:
              <select
                value={bootstrap.auth_mode}
                onChange={(e) =>
                  setBootstrap({
                    ...bootstrap,
                    auth_mode: e.target.value as 'none' | 'owner_token',
                  })
                }
                className="rounded-md bg-[#111113] border border-white/[0.09] px-2 py-1 text-[#F5F5F7]"
              >
                <option value="none">무인증 (로컬)</option>
                <option value="owner_token">소유자 토큰</option>
              </select>
            </label>
          </div>

          {bootstrap.auth_mode === 'owner_token' && (
            <div className="flex gap-2 items-center">
              <input
                type="password"
                value={ownerPassword}
                onChange={(e) => setOwnerPassword(e.target.value)}
                placeholder="새 접근 토큰/비밀번호"
                className="w-64 rounded-lg bg-[#111113] border border-white/[0.09] px-3 py-1.5 text-[#F5F5F7]"
              />
              <span className="text-[#636366]">SHA-256 해시로 안전 보관됩니다.</span>
            </div>
          )}

          <div className="text-[11px] text-[#636366] pt-2 border-t border-white/[0.06] flex flex-wrap gap-4">
            <span>ExifTool: {settings.stats.binaries.exiftool ? '연결됨' : '미설치'}</span>
            <span>FFmpeg: {settings.stats.binaries.ffmpeg ? '연결됨' : '미설치'}</span>
            <span>FFprobe: {settings.stats.binaries.ffprobe ? '연결됨' : '미설치'}</span>
          </div>
        </div>
      </section>
      )}

      {isSectionMounted('mobile') && (
        <div className={showSection('mobile') ? '' : 'hidden'}>
          <MobileConnectSettings
            isLocalClient={settings.is_local_client}
            storagesProp={storages}
            onNotify={onNotify}
            onReloadSettings={onReloadAll}
            onNavigateSection={(sec) => {
              setTreeQuery('')
              selectSection(sec)
            }}
          />
        </div>
      )}

      {isSectionMounted('public-share') && (
        <div className={showSection('public-share') ? '' : 'hidden'}>
          <PublicShareSettings
            isLocalClient={settings.is_local_client}
            onNotify={onNotify}
          />
        </div>
      )}

      {isSectionMounted('diagnostics') && (
        <div className={showSection('diagnostics') ? '' : 'hidden'}>
          <SelfDiagnosticSettings
            isLocalClient={settings.is_local_client}
            onNotify={onNotify}
            onAutoHealChanged={() => onReloadAll()}
          />
        </div>
      )}
        </div>
      </div>

      {hasUnsavedRuntimeChanges && (
        <div
          role="region"
          aria-label="저장되지 않은 설정 변경사항"
          className="fixed bottom-12 left-1/2 -translate-x-1/2 z-40 max-w-[calc(100vw-2rem)] rounded-2xl border border-[#0A84FF]/40 bg-[#1C1C1E]/95 backdrop-blur-xl shadow-2xl px-4 py-2.5 flex flex-wrap items-center gap-3"
        >
          <span className="inline-flex items-center gap-2 text-xs text-[#F5F5F7] font-medium">
            <span className="w-2 h-2 rounded-full bg-[#0A84FF] animate-pulse shrink-0" />
            저장되지 않은 설정이 있습니다
          </span>
          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={discardRuntimeChanges}
              disabled={savingRuntime || reidRunning}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-[#D1D1D6] text-xs transition disabled:opacity-50"
            >
              <RotateCcw className="w-3 h-3" />
              되돌리기
            </button>
            {hasFaceThresholdChanges && (
              <button
                type="button"
                onClick={saveRuntimeAndRunReID}
                disabled={savingRuntime || reidRunning}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A84FF]/20 hover:bg-[#0A84FF]/30 border border-[#0A84FF]/40 text-[#64D2FF] text-xs font-medium transition disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {reidRunning ? 'Re-ID 중…' : '저장 + Re-ID 재실행'}
              </button>
            )}
            <button
              type="button"
              onClick={() => saveRuntime()}
              disabled={savingRuntime || reidRunning}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium shadow-sm transition disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              {savingRuntime ? '저장 중…' : '설정 저장'}
            </button>
          </div>
        </div>
      )}

      {pickerTarget && (
        <DirPickerModal
          title={
            typeof pickerTarget === 'object' && pickerTarget.type === 'mobile_backup_base'
              ? `'${pickerTarget.storage.name}' 모바일 백업 기준 폴더 선택`
              : pickerTarget === 'new_storage'
                ? 'DAS 사진 최상단 폴더 선택 (다중 선택 가능)'
                : pickerTarget === 'db_dir'
                  ? '코어 DB 저장 폴더 선택'
                  : pickerTarget === 'backup_export_dir'
                    ? 'DB 백업 파일(.db)을 내보낼 폴더 선택'
                    : pickerTarget === 'backup_restore_file'
                      ? '복원할 DB 백업 파일(.db) 선택'
                      : '캐시 저장 폴더 선택'
          }
          initialPath={
            typeof pickerTarget === 'object' && pickerTarget.type === 'mobile_backup_base'
              ? pickerTarget.storage.mobile_backup_base_rel_path
                ? `${pickerTarget.storage.root_abs_path.replace(/\/+$/, '')}/${pickerTarget.storage.mobile_backup_base_rel_path}`
                : pickerTarget.storage.root_abs_path
              : undefined
          }
          multiple={pickerTarget === 'new_storage'}
          fileExt={pickerTarget === 'backup_restore_file' ? '.db' : undefined}
          initialSelected={pickerTarget === 'new_storage' ? newStoragePaths : undefined}
          onClose={() => setPickerTarget(null)}
          onSelect={async (chosen) => {
            if (typeof pickerTarget === 'object' && pickerTarget.type === 'mobile_backup_base') {
              const targetStorage = pickerTarget.storage
              try {
                await api.updateStorage(targetStorage.id, {
                  mobile_backup_base_rel_path: chosen,
                })
                onReloadAll()
                onNotify(`'${targetStorage.name}' 모바일 백업 기준 폴더를 지정했습니다.`)
              } catch (e) {
                onNotify(e instanceof Error ? e.message : '모바일 백업 기준 폴더 지정 실패')
              }
            } else if (pickerTarget === 'backup_export_dir') {
              setExportingBackup(true)
              try {
                const res = await api.exportBackup(chosen)
                setLastExportedBackup({
                  path: res.path,
                  filename: res.filename,
                  size_bytes: res.size_bytes,
                })
                onNotify(`DB 백업을 내보냈습니다: ${res.filename} (${formatBytes(res.size_bytes)})`)
              } catch (e) {
                onNotify(e instanceof Error ? e.message : 'DB 백업 내보내기 실패')
              } finally {
                setExportingBackup(false)
              }
            } else if (pickerTarget === 'backup_restore_file') {
              const fname = chosen.split('/').pop() || chosen
              const ok = await confirmAction({
                title: '백업 파일에서 복원',
                message: `선택한 백업 파일(${fname})로 현재 DB를 교체할까요?\n\n기존 DB는 자동 롤백 백업으로 보존되며, 복원 중 진행 중인 인덱싱·AI 작업은 안전하게 일시 정지됩니다.`,
                confirmLabel: '복원 시작',
                destructive: true,
              })
              if (!ok) return
              setRestoringBackup(true)
              try {
                await api.restoreBackup(chosen)
                await loadBackups()
                onReloadAll()
                onNotify(`백업 파일(${fname})에서 전체 DB를 복원했습니다.`)
              } catch (e) {
                onNotify(e instanceof Error ? e.message : '백업 복원에 실패했습니다.')
              } finally {
                setRestoringBackup(false)
              }
            } else if (pickerTarget === 'new_storage') {
              setNewStoragePaths([])
              setNewStoragePath(chosen)
              if (!newStorageName) setNewStorageName(chosen.split('/').filter(Boolean).pop() || '내 DAS')
            } else if (pickerTarget === 'db_dir') {
              setDbPathInput(`${chosen}/dasfolio.db`)
            } else if (pickerTarget === 'local_thumb') {
              setBootstrap({ ...bootstrap, local_thumb_dir: chosen })
            } else if (pickerTarget === 'local_preview') {
              setBootstrap({ ...bootstrap, local_preview_dir: chosen })
            }
          }}
          onSelectMultiple={(paths) => {
            if (pickerTarget !== 'new_storage') return
            if (paths.length <= 1) {
              const single = paths[0] || ''
              setNewStoragePaths([])
              setNewStoragePath(single)
              if (single && !newStorageName) {
                setNewStorageName(single.split('/').filter(Boolean).pop() || '내 DAS')
              }
            } else {
              setNewStoragePaths(paths)
              setNewStoragePath('')
            }
          }}
        />
      )}
      {confirmDialog}
    </div>
  )
}
