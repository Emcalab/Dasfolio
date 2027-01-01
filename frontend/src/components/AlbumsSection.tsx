import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  FolderKanban,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Minus,
  Pencil,
  Plus,
  Search,
  Settings2,
  Square,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import { api } from '../api'
import { isImeComposing } from '../utils/keyboard'
import type { ConfirmOptions } from './ConfirmDialog'
import type { Album, AlbumCategory, MediaFilter } from '../types'

const CATEGORY_COLORS = [
  '#0A84FF',
  '#30D158',
  '#FF9F0A',
  '#FF375F',
  '#BF5AF2',
  '#64D2FF',
  '#FF6961',
  '#FFD60A',
] as const

type CategoryFilterKey = 'all' | 'uncategorized' | number

interface Props {
  albums: Album[]
  categories: AlbumCategory[]
  displayedAlbums: Album[]
  albumSort: 'updated' | 'captured' | 'name' | 'count'
  onChangeAlbumSort: (mode: 'updated' | 'captured' | 'name' | 'count') => void
  albumTileSize: number
  onChangeAlbumTileSize: (updater: number | ((prev: number) => number)) => void
  newAlbumName: string
  onChangeNewAlbumName: (val: string) => void
  creatingAlbum: boolean
  onCreateAlbum: (name: string, description?: string, categoryIds?: number[]) => Promise<boolean>
  onOpenCreateAlbumModal: () => void
  renamingAlbumId: number | null
  renamingAlbumName: string
  savingAlbumRename: boolean
  onStartRenameAlbum: (album: Album) => void
  onChangeRenamingAlbumName: (val: string) => void
  onSaveAlbumRename: (albumId: number) => Promise<void>
  onCancelRenameAlbum: () => void
  onOpenAlbum: (album: Album) => void
  onEditAlbumRule: (payload: {
    albumId: number
    albumName: string
    ruleId: number
    filter: MediaFilter
    recursive: boolean
  }) => void
  onRefreshAlbums: () => Promise<void>
  onNotify: (msg: string) => void
  confirmAction: (opts: ConfirmOptions) => Promise<boolean>
  describeFilterLabel: (filter: MediaFilter) => string
}

export function AlbumsSection({
  albums,
  categories,
  displayedAlbums,
  albumSort,
  onChangeAlbumSort,
  albumTileSize,
  onChangeAlbumTileSize,
  newAlbumName,
  onChangeNewAlbumName,
  creatingAlbum,
  onCreateAlbum,
  onOpenCreateAlbumModal,
  renamingAlbumId,
  renamingAlbumName,
  savingAlbumRename,
  onStartRenameAlbum,
  onChangeRenamingAlbumName,
  onSaveAlbumRename,
  onCancelRenameAlbum,
  onOpenAlbum,
  onEditAlbumRule,
  onRefreshAlbums,
  onNotify,
  confirmAction,
  describeFilterLabel,
}: Props) {
  const [selectedCategory, setSelectedCategory] = useState<CategoryFilterKey>('all')
  const [albumSearch, setAlbumSearch] = useState('')
  const [groupByCategory, setGroupByCategory] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('dasfolio_album_group_mode') === 'grouped'
    } catch {
      return false
    }
  })
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())

  // Batch categorization mode
  const [batchMode, setBatchMode] = useState(false)
  const [selectedAlbumIds, setSelectedAlbumIds] = useState<Set<number>>(new Set())
  const [batchCategoryIds, setBatchCategoryIds] = useState<Set<number>>(new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchQuickCatName, setBatchQuickCatName] = useState('')

  // Per-card quick category popover (keyed by `${groupPrefix}${album.id}` so grouped N:M views open only one instance)
  const [popoverKey, setPopoverKey] = useState<string | null>(null)
  const [popoverBusy, setPopoverBusy] = useState(false)
  const [popoverQuickCatName, setPopoverQuickCatName] = useState('')
  const popoverRef = useRef<HTMLDivElement | null>(null)

  // Category manager modal
  const [showManageModal, setShowManageModal] = useState(false)
  const manageModalRef = useRef<HTMLDivElement | null>(null)
  const manageTriggerFocusRef = useRef<HTMLElement | null>(null)
  const [newCatName, setNewCatName] = useState('')
  const [newCatColor, setNewCatColor] = useState<string>(CATEGORY_COLORS[0])
  const [editingCatId, setEditingCatId] = useState<number | null>(null)
  const [editingCatName, setEditingCatName] = useState('')
  const [editingCatColor, setEditingCatColor] = useState<string>(CATEGORY_COLORS[0])
  const [manageBusy, setManageBusy] = useState(false)

  // Reset selectedCategory to 'all' if the selected category was deleted
  useEffect(() => {
    if (typeof selectedCategory === 'number' && !categories.some((c) => c.id === selectedCategory)) {
      setSelectedCategory('all')
    }
  }, [categories, selectedCategory])

  // Prune stale selectedAlbumIds & batchCategoryIds when data changes
  useEffect(() => {
    const validAlbums = new Set(albums.map((a) => a.id))
    setSelectedAlbumIds((prev) => {
      let changed = false
      const next = new Set<number>()
      for (const id of prev) {
        if (validAlbums.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [albums])

  useEffect(() => {
    const validCats = new Set(categories.map((c) => c.id))
    setBatchCategoryIds((prev) => {
      let changed = false
      const next = new Set<number>()
      for (const id of prev) {
        if (validCats.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [categories])

  // Close per-card popover on outside click or Escape
  useEffect(() => {
    if (popoverKey == null) return
    const onMouseDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setPopoverKey(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setPopoverKey(null)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [popoverKey])

  // Manage modal Escape, focus containment, and focus restoration
  useEffect(() => {
    if (!showManageModal) return
    manageTriggerFocusRef.current = document.activeElement as HTMLElement | null
    const modalEl = manageModalRef.current
    const focusableSelector =
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    const firstFocusable = modalEl?.querySelector<HTMLElement>(focusableSelector)
    firstFocusable?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setShowManageModal(false)
        return
      }
      if (e.key === 'Tab' && modalEl) {
        const focusables = Array.from(modalEl.querySelectorAll<HTMLElement>(focusableSelector))
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      manageTriggerFocusRef.current?.focus?.()
    }
  }, [showManageModal])

  function toggleGroupMode(next: boolean) {
    setGroupByCategory(next)
    try {
      window.localStorage.setItem('dasfolio_album_group_mode', next ? 'grouped' : 'grid')
    } catch {
      // ignore storage errors
    }
  }

  const uncategorizedCount = useMemo(
    () => albums.filter((a) => !a.category_ids || a.category_ids.length === 0).length,
    [albums],
  )

  const categoryCounts = useMemo(() => {
    const map = new Map<number, number>()
    for (const c of categories) map.set(c.id, 0)
    for (const a of albums) {
      for (const cid of a.category_ids ?? []) {
        map.set(cid, (map.get(cid) ?? 0) + 1)
      }
    }
    return map
  }, [albums, categories])

  const filteredAlbums = useMemo(() => {
    const q = albumSearch.normalize('NFC').trim().toLowerCase()
    return displayedAlbums.filter((a) => {
      const cids = a.category_ids ?? []
      if (selectedCategory === 'uncategorized') {
        if (cids.length > 0) return false
      } else if (typeof selectedCategory === 'number') {
        if (!cids.includes(selectedCategory)) return false
      }
      if (!q) return true
      if (a.name.normalize('NFC').toLowerCase().includes(q)) return true
      return (a.categories ?? []).some((c) => c.name.normalize('NFC').toLowerCase().includes(q))
    })
  }, [displayedAlbums, selectedCategory, albumSearch])

  const groupedSections = useMemo(() => {
    if (!groupByCategory || selectedCategory !== 'all') return []
    const sections: { key: string; id: number | 'uncategorized'; name: string; color: string; items: Album[] }[] = []
    for (const cat of categories) {
      const items = filteredAlbums.filter((a) => (a.category_ids ?? []).includes(cat.id))
      if (items.length > 0) {
        sections.push({
          key: `cat-${cat.id}`,
          id: cat.id,
          name: cat.name,
          color: cat.color || '#0A84FF',
          items,
        })
      }
    }
    const uncatItems = filteredAlbums.filter((a) => !a.category_ids || a.category_ids.length === 0)
    if (uncatItems.length > 0) {
      sections.push({
        key: 'uncategorized',
        id: 'uncategorized',
        name: '미분류',
        color: '#636366',
        items: uncatItems,
      })
    }
    return sections
  }, [groupByCategory, selectedCategory, categories, filteredAlbums])

  async function handleToggleAlbumCategory(album: Album, categoryId: number) {
    if (popoverBusy) return
    const hasCategory = (album.category_ids ?? []).includes(categoryId)
    setPopoverBusy(true)
    try {
      await api.batchUpdateAlbumCategories({
        album_ids: [album.id],
        category_ids: [categoryId],
        mode: hasCategory ? 'remove' : 'add',
      })
      await onRefreshAlbums()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '앨범 카테고리 변경에 실패했습니다.')
    } finally {
      setPopoverBusy(false)
    }
  }

  async function handleQuickCreateAndAssign(album: Album) {
    const clean = popoverQuickCatName.trim()
    if (!clean || popoverBusy) return
    setPopoverBusy(true)
    try {
      const color = CATEGORY_COLORS[categories.length % CATEGORY_COLORS.length]
      const created = await api.createAlbumCategory(clean, color)
      await api.batchUpdateAlbumCategories({
        album_ids: [album.id],
        category_ids: [created.id],
        mode: 'add',
      })
      setPopoverQuickCatName('')
      await onRefreshAlbums()
      onNotify(`'${created.name}' 카테고리를 만들고 '${album.name}'에 적용했습니다.`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '카테고리 추가에 실패했습니다.')
    } finally {
      setPopoverBusy(false)
    }
  }

  async function handleQuickCreateForBatch() {
    const clean = batchQuickCatName.trim()
    if (!clean || batchBusy) return
    setBatchBusy(true)
    try {
      const color = CATEGORY_COLORS[categories.length % CATEGORY_COLORS.length]
      const created = await api.createAlbumCategory(clean, color)
      setBatchQuickCatName('')
      setBatchCategoryIds((prev) => new Set([...prev, created.id]))
      await onRefreshAlbums()
      onNotify(`'${created.name}' 카테고리를 추가했습니다.`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '카테고리 추가에 실패했습니다.')
    } finally {
      setBatchBusy(false)
    }
  }

  async function handleBatchApply(mode: 'add' | 'remove' | 'replace') {
    if (batchBusy || selectedAlbumIds.size === 0) return
    if (mode !== 'replace' && batchCategoryIds.size === 0) {
      onNotify('적용할 카테고리를 하나 이상 선택해 주세요.')
      return
    }
    if (mode === 'replace' && batchCategoryIds.size === 0) {
      const ok = await confirmAction({
        title: '선택 앨범 카테고리 모두 해제',
        message: `선택한 ${selectedAlbumIds.size}개 앨범의 카테고리를 모두 비워 미분류 상태로 바꿀까요?`,
        confirmLabel: '모두 해제',
        destructive: true,
      })
      if (!ok) return
    }
    setBatchBusy(true)
    try {
      const res = await api.batchUpdateAlbumCategories({
        album_ids: Array.from(selectedAlbumIds),
        category_ids: Array.from(batchCategoryIds),
        mode,
      })
      await onRefreshAlbums()
      const verb =
        mode === 'add' ? '카테고리를 추가했습니다' : mode === 'remove' ? '카테고리를 해제했습니다' : '카테고리를 교체했습니다'
      onNotify(`${res.updated_albums}개 앨범의 ${verb}.`)
      setSelectedAlbumIds(new Set())
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '일괄 분류 적용에 실패했습니다.')
    } finally {
      setBatchBusy(false)
    }
  }

  async function handleCreateCategoryInModal() {
    const clean = newCatName.trim()
    if (!clean || manageBusy) return
    setManageBusy(true)
    try {
      await api.createAlbumCategory(clean, newCatColor)
      setNewCatName('')
      setNewCatColor(CATEGORY_COLORS[(categories.length + 1) % CATEGORY_COLORS.length])
      await onRefreshAlbums()
      onNotify(`'${clean}' 카테고리를 생성했습니다.`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '카테고리 생성에 실패했습니다.')
    } finally {
      setManageBusy(false)
    }
  }

  async function handleSaveCategoryEdit(categoryId: number) {
    const clean = editingCatName.trim()
    if (!clean || manageBusy) return
    setManageBusy(true)
    try {
      await api.updateAlbumCategory(categoryId, { name: clean, color: editingCatColor })
      setEditingCatId(null)
      await onRefreshAlbums()
      onNotify(`카테고리를 '${clean}'(으)로 수정했습니다.`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '카테고리 수정에 실패했습니다.')
    } finally {
      setManageBusy(false)
    }
  }

  async function handleMoveCategory(index: number, delta: -1 | 1) {
    const targetIdx = index + delta
    if (manageBusy || targetIdx < 0 || targetIdx >= categories.length) return
    const ordered = categories.map((c) => c.id)
    const [moved] = ordered.splice(index, 1)
    ordered.splice(targetIdx, 0, moved)
    setManageBusy(true)
    try {
      await api.reorderAlbumCategories(ordered)
      await onRefreshAlbums()
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '카테고리 순서 변경에 실패했습니다.')
    } finally {
      setManageBusy(false)
    }
  }

  async function handleDeleteCategory(cat: AlbumCategory) {
    const ok = await confirmAction({
      title: '카테고리 삭제',
      message: `'${cat.name}' 카테고리를 삭제할까요?\n소속된 앨범과 사진은 삭제되지 않고 유지됩니다.`,
      confirmLabel: '삭제',
      destructive: true,
    })
    if (!ok) return
    setManageBusy(true)
    try {
      await api.deleteAlbumCategory(cat.id)
      await onRefreshAlbums()
      onNotify(`'${cat.name}' 카테고리를 삭제했습니다.`)
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '카테고리 삭제에 실패했습니다.')
    } finally {
      setManageBusy(false)
    }
  }

  function toggleAlbumSelection(albumId: number) {
    setSelectedAlbumIds((prev) => {
      const next = new Set(prev)
      if (next.has(albumId)) next.delete(albumId)
      else next.add(albumId)
      return next
    })
  }

  function renderAlbumCard(a: Album, keyPrefix = '') {
    const cardKey = `${keyPrefix}${a.id}`
    const isSelected = selectedAlbumIds.has(a.id)
    const albumCats = a.categories ?? []
    const isPopoverOpen = popoverKey === cardKey
    return (
      <div
        key={cardKey}
        className={`group relative space-y-2 min-w-0 rounded-xl transition ${
          batchMode && isSelected ? 'ring-2 ring-[#0A84FF] ring-offset-2 ring-offset-[#141417]' : ''
        }`}
      >
        <div
          onClick={() => {
            if (batchMode) {
              toggleAlbumSelection(a.id)
              return
            }
            onOpenAlbum(a)
          }}
          className="relative aspect-square rounded-lg bg-[#1C1C20] cursor-pointer overflow-hidden flex items-center justify-center"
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
          {batchMode && (
            <span
              aria-label={isSelected ? `${a.name} 선택됨` : `${a.name} 선택 안됨`}
              className={`absolute top-2 left-2 w-6 h-6 rounded-md flex items-center justify-center shadow-md border transition ${
                isSelected
                  ? 'bg-[#0A84FF] border-[#0A84FF] text-white'
                  : 'bg-black/60 border-white/30 text-white/80'
              }`}
            >
              {isSelected ? <Check className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5 opacity-70" />}
            </span>
          )}
        </div>

        <div className="flex items-start justify-between gap-1.5 px-0.5">
          <div className="min-w-0 flex-1">
            {renamingAlbumId === a.id && !batchMode ? (
              <div className="flex items-center gap-1">
                <input
                  autoFocus
                  aria-label={`${a.name} 새 이름`}
                  value={renamingAlbumName}
                  onChange={(e) => onChangeRenamingAlbumName(e.target.value)}
                  disabled={savingAlbumRename}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (e.key === 'Enter') void onSaveAlbumRename(a.id)
                    else if (e.key === 'Escape') onCancelRenameAlbum()
                  }}
                  className="min-w-0 flex-1 rounded bg-[#111113] border border-[#0A84FF] px-1.5 py-0.5 text-xs text-[#F5F5F7]"
                />
                <button
                  type="button"
                  disabled={savingAlbumRename || !renamingAlbumName.trim()}
                  onClick={() => void onSaveAlbumRename(a.id)}
                  aria-label="앨범 이름 저장"
                  className="p-1 rounded bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white shrink-0"
                >
                  <Check className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={onCancelRenameAlbum}
                  aria-label="앨범 이름 변경 취소"
                  className="p-1 rounded bg-white/[0.08] hover:bg-white/[0.15] text-[#AEAEB2] shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ) : (
              <div
                onClick={() => {
                  if (batchMode) {
                    toggleAlbumSelection(a.id)
                    return
                  }
                  onOpenAlbum(a)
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

            {albumCats.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1">
                {albumCats.slice(0, 3).map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      if (batchMode) return
                      setSelectedCategory((prev) => (prev === cat.id ? 'all' : cat.id))
                    }}
                    title={`'${cat.name}' 카테고리 필터`}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-white/[0.06] hover:bg-white/[0.12] text-[#E5E5EA] transition max-w-full"
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: cat.color || '#0A84FF' }}
                    />
                    <span className="truncate max-w-[84px]">{cat.name}</span>
                  </button>
                ))}
                {albumCats.length > 3 && (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] text-[#98989D] bg-white/[0.04]">
                    +{albumCats.length - 3}
                  </span>
                )}
              </div>
            )}

            {!!a.rules?.length && !batchMode && (
              <details className="mt-1 text-[11px] text-[#64B5FF]">
                <summary className="cursor-pointer">자동 추가 · {a.rules.length}개 조건</summary>
                {a.rules.map((rule) => (
                  <div key={rule.id} className="mt-2 break-all text-[#AEAEB2]">
                    {describeFilterLabel(rule.filter)}
                    {rule.recursive && ' (하위 포함)'}
                    <button
                      type="button"
                      className="ml-1.5 text-[#64B5FF] hover:underline"
                      onClick={() =>
                        onEditAlbumRule({
                          albumId: a.id,
                          albumName: a.name,
                          ruleId: rule.id,
                          filter: { ...rule.filter },
                          recursive: Boolean(rule.recursive),
                        })
                      }
                    >
                      수정
                    </button>
                    <button
                      type="button"
                      className="ml-1.5 text-[#FF6961] hover:underline"
                      onClick={async () => {
                        const ok = await confirmAction({
                          title: '자동 추가 중단',
                          message: '이 조건의 자동 추가를 중단할까요?\n기존 사진은 유지됩니다.',
                          confirmLabel: '연동 해제',
                          destructive: true,
                        })
                        if (!ok) return
                        try {
                          await api.unlinkAlbum(a.id, rule.id)
                          void onRefreshAlbums()
                        } catch {
                          onNotify('연동을 해제하지 못했습니다.')
                        }
                      }}
                    >
                      연동 해제
                    </button>
                  </div>
                ))}
              </details>
            )}
          </div>

          {!batchMode && (
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  setPopoverQuickCatName('')
                  setPopoverKey((cur) => (cur === cardKey ? null : cardKey))
                }}
                aria-label={`${a.name} 카테고리 지정`}
                title="카테고리 지정"
                className={`p-1 rounded hover:bg-white/[0.08] transition ${
                  isPopoverOpen
                    ? 'opacity-100 text-[#0A84FF] bg-[#0A84FF]/15'
                    : 'opacity-0 group-hover:opacity-100 focus:opacity-100 text-[#98989D] hover:text-[#FFD60A]'
                }`}
              >
                <Tag className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onStartRenameAlbum(a)}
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
                  void onRefreshAlbums()
                }}
                aria-label={`${a.name} 삭제`}
                title="앨범 삭제"
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-[#FF453A] transition"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {isPopoverOpen && !batchMode && (
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`${a.name} 카테고리 설정`}
            className="absolute left-0 right-0 top-full mt-1 z-40 rounded-xl border border-white/[0.14] bg-[#1C1C22] shadow-2xl p-2.5 space-y-2"
          >
            <div className="flex items-center justify-between text-[11px] font-medium text-[#E5E5EA]">
              <span>카테고리 지정 (복수 선택)</span>
              <button
                type="button"
                onClick={() => setPopoverKey(null)}
                aria-label="카테고리 지정 닫기"
                className="text-[#98989D] hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            {categories.length === 0 ? (
              <p className="text-[11px] text-[#8E8E93]">아래에서 첫 카테고리를 바로 만들어 보세요.</p>
            ) : (
              <div className="max-h-40 overflow-y-auto space-y-1">
                {categories.map((cat) => {
                  const checked = (a.category_ids ?? []).includes(cat.id)
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      disabled={popoverBusy}
                      onClick={() => void handleToggleAlbumCategory(a, cat.id)}
                      className={`w-full px-2 py-1 rounded-lg flex items-center justify-between gap-2 text-left text-xs transition ${
                        checked
                          ? 'bg-[#0A84FF]/20 text-white'
                          : 'hover:bg-white/[0.06] text-[#D1D1D6]'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: cat.color || '#0A84FF' }}
                        />
                        <span className="truncate">{cat.name}</span>
                      </span>
                      {checked && <Check className="w-3.5 h-3.5 text-[#64B5FF] shrink-0" />}
                    </button>
                  )
                })}
              </div>
            )}
            <div className="flex gap-1 pt-1 border-t border-white/[0.08]">
              <input
                value={popoverQuickCatName}
                onChange={(e) => setPopoverQuickCatName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleQuickCreateAndAssign(a)
                  }
                }}
                placeholder="새 카테고리 이름..."
                maxLength={40}
                disabled={popoverBusy}
                className="min-w-0 flex-1 rounded-lg bg-[#111113] border border-white/[0.1] px-2 py-1 text-[11px] text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
              />
              <button
                type="button"
                disabled={popoverBusy || !popoverQuickCatName.trim()}
                onClick={() => void handleQuickCreateAndAssign(a)}
                className="px-2 py-1 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white text-[11px] font-medium shrink-0"
              >
                추가
              </button>
            </div>
          </div>
        )}
      </div>
    )
  }

  const allGroupsCollapsed =
    groupedSections.length > 0 && groupedSections.every((s) => collapsedGroups.has(s.key))

  return (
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
              onClick={() => onChangeAlbumTileSize((s) => Math.max(140, s - 20))}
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
              onChange={(e) => onChangeAlbumTileSize(Number(e.target.value))}
              aria-label="앨범 크기 조절"
              className="w-20 accent-[#0A84FF] cursor-pointer h-1"
            />
            <button
              type="button"
              onClick={() => onChangeAlbumTileSize((s) => Math.min(340, s + 20))}
              disabled={albumTileSize >= 340}
              aria-label="앨범 크게"
              className="p-0.5 rounded hover:bg-white/[0.1] text-[#98989D] hover:text-white disabled:opacity-35 transition"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
          <input
            value={newAlbumName}
            onChange={(e) => onChangeNewAlbumName(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === 'Enter' && newAlbumName.trim()) {
                void onCreateAlbum(
                  newAlbumName,
                  '',
                  typeof selectedCategory === 'number' ? [selectedCategory] : undefined,
                )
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
                void onCreateAlbum(
                  newAlbumName,
                  '',
                  typeof selectedCategory === 'number' ? [selectedCategory] : undefined,
                )
              } else {
                onOpenCreateAlbumModal()
              }
            }}
            className="px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1 transition"
          >
            <Plus className="w-3.5 h-3.5" />
            생성
          </button>
        </div>
      </header>

      {/* Top Category Filter Chips Bar */}
      {albums.length > 0 && (
        <div
          role="region"
          aria-label="앨범 카테고리 필터"
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            aria-pressed={selectedCategory === 'all'}
            onClick={() => setSelectedCategory('all')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition ${
              selectedCategory === 'all'
                ? 'bg-[#0A84FF] border-[#0A84FF] text-white'
                : 'bg-white/[0.05] border-white/[0.08] text-[#D1D1D6] hover:bg-white/[0.1]'
            }`}
          >
            <span>전체</span>
            <span className="text-[10px] opacity-80 tabular-nums">{albums.length}</span>
          </button>

          {categories.map((cat) => {
            const active = selectedCategory === cat.id
            const cnt = categoryCounts.get(cat.id) ?? 0
            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedCategory(active ? 'all' : cat.id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition ${
                  active
                    ? 'bg-white/[0.18] border-white/[0.35] text-white'
                    : 'bg-white/[0.05] border-white/[0.08] text-[#D1D1D6] hover:bg-white/[0.1]'
                }`}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: cat.color || '#0A84FF' }}
                />
                <span>{cat.name}</span>
                <span className="text-[10px] opacity-75 tabular-nums">{cnt}</span>
              </button>
            )
          })}

          {categories.length > 0 && uncategorizedCount > 0 && (
            <button
              type="button"
              aria-pressed={selectedCategory === 'uncategorized'}
              onClick={() =>
                setSelectedCategory((prev) => (prev === 'uncategorized' ? 'all' : 'uncategorized'))
              }
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition ${
                selectedCategory === 'uncategorized'
                  ? 'bg-white/[0.18] border-white/[0.35] text-white'
                  : 'bg-white/[0.04] border-white/[0.08] text-[#98989D] hover:bg-white/[0.1] hover:text-white'
              }`}
            >
              <span>미분류</span>
              <span className="text-[10px] opacity-75 tabular-nums">{uncategorizedCount}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setEditingCatId(null)
              setShowManageModal(true)
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium border border-dashed border-white/[0.18] text-[#98989D] hover:text-white hover:border-white/[0.35] hover:bg-white/[0.05] transition"
          >
            <Settings2 className="w-3 h-3" />
            카테고리 관리
          </button>
        </div>
      )}

      {/* Toolbar: Count + Search + View Toggle + Batch Mode + Sort */}
      {albums.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[#8E8E93] tabular-nums">
              {filteredAlbums.length === albums.length
                ? `총 ${albums.length.toLocaleString()}개 앨범`
                : `${filteredAlbums.length.toLocaleString()} / ${albums.length.toLocaleString()}개 앨범`}
            </span>
            <div className="relative">
              <Search className="w-3 h-3 text-[#636366] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={albumSearch}
                onChange={(e) => setAlbumSearch(e.target.value)}
                placeholder="앨범 · 카테고리 검색"
                aria-label="앨범 검색"
                className="w-40 sm:w-48 rounded-lg bg-[#111113] border border-white/[0.08] pl-7 pr-6 py-1 text-[11px] text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
              />
              {albumSearch && (
                <button
                  type="button"
                  onClick={() => setAlbumSearch('')}
                  aria-label="앨범 검색어 지우기"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[#636366] hover:text-white"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {selectedCategory === 'all' && categories.length > 0 && (
              <div
                role="group"
                aria-label="앨범 보기 방식"
                className="inline-flex items-center rounded-lg bg-[#111113] border border-white/[0.08] p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={!groupByCategory}
                  onClick={() => toggleGroupMode(false)}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
                    !groupByCategory ? 'bg-white/[0.14] text-white' : 'text-[#98989D] hover:text-white'
                  }`}
                >
                  <LayoutGrid className="w-3 h-3" />
                  그리드
                </button>
                <button
                  type="button"
                  aria-pressed={groupByCategory}
                  onClick={() => toggleGroupMode(true)}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
                    groupByCategory ? 'bg-white/[0.14] text-white' : 'text-[#98989D] hover:text-white'
                  }`}
                >
                  <FolderKanban className="w-3 h-3" />
                  그룹별
                </button>
              </div>
            )}

            <button
              type="button"
              aria-pressed={batchMode}
              onClick={() => {
                setPopoverKey(null)
                setBatchMode((v) => {
                  if (v) {
                    setSelectedAlbumIds(new Set())
                    setBatchCategoryIds(new Set())
                  }
                  return !v
                })
              }}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium transition ${
                batchMode
                  ? 'bg-[#0A84FF]/20 border-[#0A84FF] text-[#64B5FF]'
                  : 'bg-[#111113] border-white/[0.08] text-[#D1D1D6] hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              <CheckSquare className="w-3 h-3" />
              일괄 분류
            </button>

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
                  onClick={() => onChangeAlbumSort(key)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
                    albumSort === key ? 'bg-[#0A84FF] text-white' : 'text-[#98989D] hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Batch Categorization Action Bar */}
      {batchMode && albums.length > 0 && (
        <div
          role="region"
          aria-label="앨범 일괄 카테고리 분류"
          className="rounded-xl border border-[#0A84FF]/35 bg-[#0A84FF]/[0.08] p-3 space-y-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[#64B5FF] tabular-nums">
                {selectedAlbumIds.size}개 앨범 선택됨
              </span>
              <button
                type="button"
                onClick={() => setSelectedAlbumIds(new Set(filteredAlbums.map((a) => a.id)))}
                className="px-2 py-0.5 rounded bg-white/[0.08] hover:bg-white/[0.15] text-[11px] text-[#E5E5EA]"
              >
                현재 표시 {filteredAlbums.length}개 전체 선택
              </button>
              {selectedAlbumIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedAlbumIds(new Set())}
                  className="px-2 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.12] text-[11px] text-[#AEAEB2]"
                >
                  선택 해제
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setBatchMode(false)
                setSelectedAlbumIds(new Set())
                setBatchCategoryIds(new Set())
              }}
              className="text-[11px] text-[#98989D] hover:text-white"
            >
              완료
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-[#98989D] mr-1">적용할 카테고리:</span>
            {categories.map((cat) => {
              const picked = batchCategoryIds.has(cat.id)
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={picked}
                  onClick={() =>
                    setBatchCategoryIds((prev) => {
                      const next = new Set(prev)
                      if (next.has(cat.id)) next.delete(cat.id)
                      else next.add(cat.id)
                      return next
                    })
                  }
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] border transition ${
                    picked
                      ? 'bg-[#0A84FF] border-[#0A84FF] text-white font-medium'
                      : 'bg-[#111113] border-white/[0.12] text-[#D1D1D6] hover:bg-white/[0.08]'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ backgroundColor: picked ? '#FFFFFF' : cat.color || '#0A84FF' }}
                  />
                  {cat.name}
                </button>
              )
            })}
            <div className="inline-flex items-center gap-1">
              <input
                value={batchQuickCatName}
                onChange={(e) => setBatchQuickCatName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleQuickCreateForBatch()
                  }
                }}
                placeholder="+ 새 카테고리"
                maxLength={40}
                disabled={batchBusy}
                className="w-28 rounded-full bg-[#111113] border border-white/[0.12] px-2.5 py-0.5 text-[11px] text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
              />
              {batchQuickCatName.trim() && (
                <button
                  type="button"
                  disabled={batchBusy}
                  onClick={() => void handleQuickCreateForBatch()}
                  className="px-2 py-0.5 rounded-full bg-[#0A84FF] text-white text-[11px] font-medium"
                >
                  추가
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={batchBusy || selectedAlbumIds.size === 0 || batchCategoryIds.size === 0}
              onClick={() => void handleBatchApply('add')}
              className="px-3 py-1 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white text-[11px] font-medium transition"
            >
              카테고리 추가
            </button>
            <button
              type="button"
              disabled={batchBusy || selectedAlbumIds.size === 0}
              onClick={() => void handleBatchApply('replace')}
              className="px-3 py-1 rounded-lg bg-white/[0.1] hover:bg-white/[0.16] disabled:opacity-40 text-[#F5F5F7] text-[11px] font-medium transition"
            >
              선택 카테고리로 교체
            </button>
            <button
              type="button"
              disabled={batchBusy || selectedAlbumIds.size === 0 || batchCategoryIds.size === 0}
              onClick={() => void handleBatchApply('remove')}
              className="px-3 py-1 rounded-lg bg-[#FF453A]/15 hover:bg-[#FF453A]/25 border border-[#FF453A]/30 disabled:opacity-40 text-[#FF8A80] text-[11px] font-medium transition"
            >
              카테고리 해제
            </button>
          </div>
        </div>
      )}

      {/* Main Content: Empty / Filtered Empty / Grouped / Grid */}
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
            onClick={onOpenCreateAlbumModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] text-white text-xs font-medium transition"
          >
            <Plus className="w-3.5 h-3.5" />
            새 앨범 만들기
          </button>
        </div>
      ) : filteredAlbums.length === 0 ? (
        <div className="rounded-xl border border-white/[0.07] bg-[#1B1B1F] px-6 py-8 text-center space-y-2">
          <div className="text-sm font-medium text-[#E5E5EA]">조건에 맞는 앨범이 없습니다</div>
          <button
            type="button"
            onClick={() => {
              setSelectedCategory('all')
              setAlbumSearch('')
            }}
            className="px-3 py-1 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] text-xs text-[#64B5FF]"
          >
            필터 초기화
          </button>
        </div>
      ) : groupByCategory && selectedCategory === 'all' && categories.length > 0 ? (
        <div className="space-y-5">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => {
                if (allGroupsCollapsed) {
                  setCollapsedGroups(new Set())
                } else {
                  setCollapsedGroups(new Set(groupedSections.map((s) => s.key)))
                }
              }}
              className="text-[11px] text-[#98989D] hover:text-white transition"
            >
              {allGroupsCollapsed ? '모두 펼치기' : '모두 접기'}
            </button>
          </div>
          {groupedSections.map((section) => {
            const collapsed = collapsedGroups.has(section.key)
            return (
              <div key={section.key} className="space-y-3">
                <button
                  type="button"
                  aria-expanded={!collapsed}
                  onClick={() =>
                    setCollapsedGroups((prev) => {
                      const next = new Set(prev)
                      if (next.has(section.key)) next.delete(section.key)
                      else next.add(section.key)
                      return next
                    })
                  }
                  className="w-full flex items-center justify-between gap-2 pb-1.5 border-b border-white/[0.07] text-left group/sec"
                >
                  <span className="inline-flex items-center gap-2 text-sm font-semibold text-[#F5F5F7]">
                    {collapsed ? (
                      <ChevronRight className="w-4 h-4 text-[#98989D]" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-[#98989D]" />
                    )}
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: section.color }}
                    />
                    <span>{section.name}</span>
                    <span className="text-xs font-normal text-[#8E8E93] tabular-nums">
                      ({section.items.length})
                    </span>
                  </span>
                  <span className="text-[11px] text-[#636366] group-hover/sec:text-[#98989D]">
                    {collapsed ? '펼치기' : '접기'}
                  </span>
                </button>
                {!collapsed && (
                  <div
                    className="grid gap-4"
                    style={{
                      gridTemplateColumns: `repeat(auto-fill, minmax(${albumTileSize}px, 1fr))`,
                    }}
                  >
                    {section.items.map((a) => renderAlbumCard(a, `${section.key}-`))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <div
          className="grid gap-4"
          style={{
            gridTemplateColumns: `repeat(auto-fill, minmax(${albumTileSize}px, 1fr))`,
          }}
        >
          {filteredAlbums.map((a) => renderAlbumCard(a))}
        </div>
      )}

      {/* Category Manager Modal */}
      {showManageModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="앨범 카테고리 관리"
          className="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setShowManageModal(false)
          }}
        >
          <div
            ref={manageModalRef}
            className="w-full max-w-md rounded-2xl border border-white/[0.12] bg-[#1C1C22] shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-[#F5F5F7]">앨범 카테고리 관리</h2>
                <p className="text-[11px] text-[#8E8E93] mt-0.5">
                  앨범 하나에 여러 카테고리를 자유롭게 지정할 수 있습니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowManageModal(false)}
                aria-label="카테고리 관리 닫기"
                className="p-1 rounded-lg text-[#98989D] hover:text-white hover:bg-white/[0.08]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {/* Create new category */}
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    value={newCatName}
                    onChange={(e) => setNewCatName(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return
                      if (e.key === 'Enter') void handleCreateCategoryInModal()
                    }}
                    placeholder="새 카테고리 이름 (예: 여행, 가족, 취미)"
                    maxLength={40}
                    disabled={manageBusy}
                    className="flex-1 rounded-lg bg-[#111113] border border-white/[0.12] px-3 py-1.5 text-xs text-[#F5F5F7] placeholder:text-[#636366] focus:outline-none focus:border-[#0A84FF]"
                  />
                  <button
                    type="button"
                    disabled={manageBusy || !newCatName.trim()}
                    onClick={() => void handleCreateCategoryInModal()}
                    className="px-3 py-1.5 rounded-lg bg-[#0A84FF] hover:bg-[#0071E3] disabled:opacity-40 text-white text-xs font-medium shrink-0"
                  >
                    추가
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-[#8E8E93] mr-1">색상</span>
                  {CATEGORY_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`색상 ${hex}`}
                      aria-pressed={newCatColor === hex}
                      onClick={() => setNewCatColor(hex)}
                      className={`w-5 h-5 rounded-full transition ${
                        newCatColor === hex ? 'ring-2 ring-white ring-offset-2 ring-offset-[#1C1C22]' : 'opacity-75 hover:opacity-100'
                      }`}
                      style={{ backgroundColor: hex }}
                    />
                  ))}
                </div>
              </div>

              {/* Existing categories list */}
              <div className="max-h-72 overflow-y-auto divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-[#141418]">
                {categories.length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-[#636366]">
                    등록된 카테고리가 없습니다. 위에서 새 카테고리를 만들어 보세요.
                  </div>
                ) : (
                  categories.map((cat, idx) => (
                    <div key={cat.id} className="px-3 py-2.5 flex items-center justify-between gap-2">
                      {editingCatId === cat.id ? (
                        <div className="flex-1 space-y-2">
                          <div className="flex items-center gap-1.5">
                            <input
                              autoFocus
                              aria-label={`${cat.name} 수정 이름`}
                              value={editingCatName}
                              onChange={(e) => setEditingCatName(e.target.value)}
                              onKeyDown={(e) => {
                                if (isImeComposing(e)) return
                                if (e.key === 'Enter') void handleSaveCategoryEdit(cat.id)
                                else if (e.key === 'Escape') setEditingCatId(null)
                              }}
                              maxLength={40}
                              className="flex-1 rounded bg-[#111113] border border-[#0A84FF] px-2 py-1 text-xs text-white"
                            />
                            <button
                              type="button"
                              disabled={manageBusy || !editingCatName.trim()}
                              onClick={() => void handleSaveCategoryEdit(cat.id)}
                              aria-label="카테고리 저장"
                              className="p-1 rounded bg-[#0A84FF] text-white"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingCatId(null)}
                              aria-label="카테고리 수정 취소"
                              className="p-1 rounded bg-white/[0.08] text-[#AEAEB2]"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {CATEGORY_COLORS.map((hex) => (
                              <button
                                key={hex}
                                type="button"
                                onClick={() => setEditingCatColor(hex)}
                                className={`w-4 h-4 rounded-full ${
                                  editingCatColor === hex ? 'ring-2 ring-white ring-offset-1 ring-offset-[#141418]' : 'opacity-70 hover:opacity-100'
                                }`}
                                style={{ backgroundColor: hex }}
                              />
                            ))}
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span
                              className="w-2.5 h-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: cat.color || '#0A84FF' }}
                            />
                            <span className="text-xs font-medium text-[#F5F5F7] truncate">
                              {cat.name}
                            </span>
                            <span className="text-[11px] text-[#636366] tabular-nums shrink-0">
                              {(categoryCounts.get(cat.id) ?? 0)}개
                            </span>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              disabled={manageBusy || idx === 0}
                              onClick={() => void handleMoveCategory(idx, -1)}
                              aria-label={`${cat.name} 위로 이동`}
                              className="p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-white disabled:opacity-25"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={manageBusy || idx === categories.length - 1}
                              onClick={() => void handleMoveCategory(idx, 1)}
                              aria-label={`${cat.name} 아래로 이동`}
                              className="p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-white disabled:opacity-25"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={manageBusy}
                              onClick={() => {
                                setEditingCatId(cat.id)
                                setEditingCatName(cat.name)
                                setEditingCatColor(cat.color || CATEGORY_COLORS[0])
                              }}
                              aria-label={`${cat.name} 수정`}
                              className="p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-[#64B5FF]"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={manageBusy}
                              onClick={() => void handleDeleteCategory(cat)}
                              aria-label={`${cat.name} 삭제`}
                              className="p-1 rounded hover:bg-white/[0.08] text-[#98989D] hover:text-[#FF453A]"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
